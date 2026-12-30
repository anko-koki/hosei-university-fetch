"""Safe KEY=VALUE environment-file validation for the Linux helper installer."""

from __future__ import annotations

import grp
import os
import re
import sys
from pathlib import Path
from typing import Any, Callable, Sequence

if __package__:
    from .circuit_breaker import validate_cb_state_file_contents
    from .config import (
        ConfigValidationError,
        DEFAULT_SOCKET_PATH,
        DEFAULT_UNIT_CB_STATE_PATH,
        HelperConfig,
        is_placeholder_value,
        probe_active_socket_listener,
        resolve_effective_oci_selectors,
        resolve_socket_path,
        validate_cb_state_path,
        validate_cb_state_target,
        validate_socket_parent_dir,
    )
else:  # Executed directly as a script by install.sh under python3 -I.
    import importlib.util
    import types

    _package_name = "_hoppii_vpn_helper_standalone"
    _package = types.ModuleType(_package_name)
    _package.__path__ = [str(Path(__file__).resolve().parent)]
    sys.modules[_package_name] = _package

    def _load_standalone_submodule(name: str):
        module_path = Path(__file__).resolve().with_name(f"{name}.py")
        spec = importlib.util.spec_from_file_location(
            f"{_package_name}.{name}", module_path
        )
        if spec is None or spec.loader is None:
            raise ImportError(f"Could not load helper {name} module.")
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        return module

    _config_module = _load_standalone_submodule("config")
    _circuit_breaker_module = _load_standalone_submodule("circuit_breaker")
    ConfigValidationError = _config_module.ConfigValidationError
    DEFAULT_SOCKET_PATH = _config_module.DEFAULT_SOCKET_PATH
    DEFAULT_UNIT_CB_STATE_PATH = _config_module.DEFAULT_UNIT_CB_STATE_PATH
    HelperConfig = _config_module.HelperConfig
    is_placeholder_value = _config_module.is_placeholder_value
    probe_active_socket_listener = _config_module.probe_active_socket_listener
    resolve_effective_oci_selectors = _config_module.resolve_effective_oci_selectors
    resolve_socket_path = _config_module.resolve_socket_path
    validate_cb_state_path = _config_module.validate_cb_state_path
    validate_cb_state_target = _config_module.validate_cb_state_target
    validate_socket_parent_dir = _config_module.validate_socket_parent_dir
    validate_cb_state_file_contents = _circuit_breaker_module.validate_cb_state_file_contents

_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_OCI_SELECTOR_KEYS = ("OCI_VPN_SECRET_OCID", "OCI_VAULT_ID", "OCI_VPN_SECRET_NAME")
DEFAULT_ALLOWED_SOCKET_ROOTS = ("/run",)
DEFAULT_SYSTEMD_SOCKET_ROOTS = DEFAULT_ALLOWED_SOCKET_ROOTS
DEFAULT_ALLOWED_CB_STATE_ROOTS = ("/var/lib/hoppii-vpn-helper", "/run")


def _is_unicode_noncharacter(codepoint: int) -> bool:
    return 0xFDD0 <= codepoint <= 0xFDEF or (codepoint & 0xFFFE) == 0xFFFE


def _validate_env_line_chars(line: str, lineno: int) -> None:
    for char in line:
        codepoint = ord(char)
        if char in (" ", "\t"):
            continue
        if codepoint < 0x20 or codepoint == 0x7F or 0x80 <= codepoint <= 0x9F:
            raise ValueError(
                f"Invalid env file line {lineno}: control characters and NUL bytes are not allowed."
            )
        if 0xD800 <= codepoint <= 0xDFFF:
            raise ValueError(
                f"Invalid env file line {lineno}: Unicode surrogates are not allowed."
            )
        if _is_unicode_noncharacter(codepoint):
            raise ValueError(
                f"Invalid env file line {lineno}: Unicode noncharacters are not allowed."
            )
        if char.isspace():
            raise ValueError(
                f"Invalid env file line {lineno}: non-ASCII whitespace and Unicode line "
                "separators are not allowed."
            )

FRESH_START_COMMAND = "sudo systemctl enable --now hoppii-vpn-helper.service"
DEFERRED_UPGRADE_COMMAND = (
    "sudo systemctl enable hoppii-vpn-helper.service && "
    "sudo systemctl restart hoppii-vpn-helper.service"
)
ACTIVE_SERVICE_WARNING = (
    "WARNING: hoppii-vpn-helper.service is already active and is still running the "
    "previously installed helper process and environment. The newly installed code "
    "will not take effect until the service is restarted."
)


def _parse_env_value(raw_value: str, lineno: int) -> str:
    value = raw_value.strip(" \t")
    if value[:1] == "'":
        if len(value) < 2 or value[-1] != "'":
            raise ValueError(f"Invalid env file line {lineno}: unmatched quote in value.")
        inner = value[1:-1]
        if "'" in inner:
            raise ValueError(
                f"Invalid env file line {lineno}: embedded single quote or trailing "
                "characters after closing quote."
            )
        if "\\" in inner:
            raise ValueError(
                f"Invalid env file line {lineno}: backslash escapes are not allowed "
                "in single-quoted values."
            )
        return inner
    if value[:1] == '"':
        result: list[str] = []
        index = 1
        while index < len(value):
            char = value[index]
            if char == "\\":
                index += 1
                if index >= len(value):
                    raise ValueError(
                        f"Invalid env file line {lineno}: unterminated double-quoted value."
                    )
                escaped = value[index]
                if escaped not in ("\\", '"'):
                    raise ValueError(
                        f"Invalid env file line {lineno}: unsupported backslash escape "
                        "in double-quoted value."
                    )
                result.append(escaped)
                index += 1
                continue
            if char == '"':
                if index != len(value) - 1:
                    raise ValueError(
                        f"Invalid env file line {lineno}: trailing characters after closing quote."
                    )
                return "".join(result)
            result.append(char)
            index += 1
        raise ValueError(f"Invalid env file line {lineno}: unmatched quote in value.")
    if any(char in value for char in ("'", '"', "\\")):
        raise ValueError(
            f"Invalid env file line {lineno}: unquoted values must not contain quotes "
            "or backslash escapes."
        )
    return value


def parse_env_file(path: str | Path) -> dict[str, str]:
    """Parse strict KEY=VALUE lines without executing shell code.

    Splitting and trimming intentionally mirror systemd's ASCII-only env-file
    syntax instead of Python's Unicode-aware str.splitlines()/str.strip().
    """
    values: dict[str, str] = {}
    text = Path(path).read_bytes().decode("utf-8")
    for lineno, raw_line in enumerate(text.split("\n"), 1):
        line = raw_line[:-1] if raw_line.endswith("\r") else raw_line
        _validate_env_line_chars(line, lineno)
        stripped = line.strip(" \t")
        if not stripped or stripped.startswith("#"):
            continue
        tail = line.rstrip(" \t")
        backslashes = len(tail) - len(tail.rstrip("\\"))
        if backslashes % 2 == 1:
            raise ValueError(
                f"Invalid env file line {lineno}: dangling line continuation is not supported."
            )
        if "=" not in stripped:
            raise ValueError(f"Invalid env file line {lineno}: expected KEY=VALUE.")
        key, raw_value = stripped.split("=", 1)
        key = key.strip(" \t")
        if not _KEY_RE.match(key):
            raise ValueError(f"Invalid env file line {lineno}: invalid variable name.")
        values[key] = _parse_env_value(raw_value, lineno)
    return values


def _configured(value: str | None) -> bool:
    return bool(value and value.strip(" \t") and not is_placeholder_value(value))


def effective_oci_selectors(
    values: dict[str, str],
) -> tuple[str | None, str | None, str | None]:
    """Resolve effective OCI Vault selectors using the daemon's shared rules."""
    return resolve_effective_oci_selectors(
        values.get("OCI_VPN_SECRET_OCID"),
        values.get("OCI_VAULT_ID"),
        values.get("OCI_VPN_SECRET_NAME"),
    )


def validation_errors(
    values: dict[str, str],
    group_resolver: Callable[[str], Any] | None = None,
) -> list[str]:
    """Run the exact same config validation as the daemon."""
    resolver = group_resolver or grp.getgrnam
    try:
        HelperConfig.from_mapping(values, group_resolver=resolver)
    except ConfigValidationError as exc:
        return list(exc.errors)
    except ValueError as exc:
        return [str(exc)]
    return []


def deferred_start_guidance(service_active: bool = False) -> str:
    """Return consistent remediation guidance for fresh and deferred upgrades."""
    if service_active:
        return (
            f"{ACTIVE_SERVICE_WARNING}\n"
            "VPN helper service start deferred. Edit /etc/hoppii-vpn-helper/env, then run: "
            f"{DEFERRED_UPGRADE_COMMAND}"
        )
    return (
        "VPN helper service start deferred. Edit /etc/hoppii-vpn-helper/env, then run: "
        f"{FRESH_START_COMMAND}"
    )


def _path_within_root(path: str, root: str) -> bool:
    if path == root:
        return True
    prefix = root if root.endswith(os.sep) else f"{root}{os.sep}"
    return path.startswith(prefix)


def _is_hidden_run_user_path(path: str) -> bool:
    return any(
        path == hidden or path.startswith(f"{hidden}{os.sep}")
        for hidden in ("/run/user", "/var/run/user")
    )


def _has_raw_dot_segments(path: str) -> bool:
    return any(segment in (".", "..") for segment in path.split("/"))


def _socket_traversal_error(path: str) -> str:
    return (
        f"VPN_HELPER_SOCKET_PATH {path} must not contain raw '.' or '..' path components: "
        "the shipped systemd unit uses ProtectSystem=strict and PrivateTmp=true, so lexical "
        "path traversal is rejected before checking /run visibility."
    )


def _cb_state_traversal_error(path: str) -> str:
    return (
        f"VPN_HELPER_CB_STATE_PATH {path} must not contain raw '.' or '..' path components: "
        "the shipped systemd unit uses ProtectSystem=strict, ProtectHome=true, and "
        "PrivateTmp=true, so lexical path traversal is rejected before checking /run "
        "or /var/lib/hoppii-vpn-helper visibility."
    )


def _positive_pid(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if value > 0 else None


def _socket_root_error(parent: str, roots: Sequence[str]) -> str:
    return (
        f"VPN_HELPER_SOCKET_PATH parent directory {parent} is not writable and "
        "visible inside hoppii-vpn-helper.service: the shipped systemd unit uses "
        "ProtectSystem=strict and PrivateTmp=true, so the socket must be under a "
        "client-visible writable root ("
        + ", ".join(roots)
        + ")."
    )


def _socket_lexical_error(parent: str, lexical_parent: str) -> str:
    return (
        f"VPN_HELPER_SOCKET_PATH parent directory {parent} is not writable and "
        "visible inside hoppii-vpn-helper.service: the shipped systemd unit uses "
        "ProtectSystem=strict and PrivateTmp=true, so the lexical socket path must be "
        f"under /run or /var/run (got {lexical_parent}); symlinks outside /run do not "
        "make the path visible inside the service."
    )


def _cb_state_systemd_error(parent: str) -> str:
    return (
        f"VPN_HELPER_CB_STATE_PATH parent directory {parent} is not writable and "
        "visible inside hoppii-vpn-helper.service: the shipped systemd unit uses "
        "ProtectSystem=strict, ProtectHome=true, and PrivateTmp=true, so the state file "
        "must be under /var/lib/hoppii-vpn-helper or /run (excluding /run/user)."
    )


def build_install_plan(
    values: dict[str, str],
    group_resolver: Callable[[str], Any] | None = None,
    service_active: bool = False,
    active_service_pid: Any = None,
    *,
    allowed_socket_roots: Sequence[str] | None = None,
    default_cb_state_path: str | None = None,
) -> dict:
    errors = validation_errors(values, group_resolver=group_resolver)
    use_default_systemd_validation = (
        allowed_socket_roots is None
        or tuple(allowed_socket_roots) == tuple(DEFAULT_SYSTEMD_SOCKET_ROOTS)
    )
    raw_socket_path = values.get("VPN_HELPER_SOCKET_PATH", "")
    if isinstance(raw_socket_path, str) and not any(
        "VPN_HELPER_SOCKET_PATH" in error for error in errors
    ):
        socket_path = resolve_socket_path(env=values) or DEFAULT_SOCKET_PATH
        parent = os.path.dirname(socket_path) or "/"
        canonical_parent = os.path.realpath(parent)
        if use_default_systemd_validation:
            canonical_root = os.path.realpath("/run")
            if _has_raw_dot_segments(socket_path):
                errors.append(_socket_traversal_error(socket_path))
            elif not (
                _path_within_root(parent, "/run")
                or _path_within_root(parent, "/var/run")
            ):
                errors.append(_socket_lexical_error(parent, parent))
            elif _is_hidden_run_user_path(parent) or _is_hidden_run_user_path(
                canonical_parent
            ):
                errors.append(
                    f"VPN_HELPER_SOCKET_PATH parent directory {parent} is hidden from "
                    "hoppii-vpn-helper.service: ProtectHome=true hides /run/user and "
                    "/var/run/user, so the socket must not be placed there."
                )
            elif not _path_within_root(canonical_parent, canonical_root):
                errors.append(_socket_root_error(parent, (canonical_root,)))
            else:
                try:
                    validate_socket_parent_dir(socket_path)
                except ValueError as exc:
                    errors.append(str(exc))
        else:
            roots = tuple(
                os.path.realpath(root) for root in allowed_socket_roots
            )
            if not any(_path_within_root(canonical_parent, root) for root in roots):
                errors.append(_socket_root_error(parent, roots))
            else:
                try:
                    validate_socket_parent_dir(socket_path)
                except ValueError as exc:
                    errors.append(str(exc))

        if not any("VPN_HELPER_SOCKET_PATH" in error for error in errors):
            active_listener, peer_pid = probe_active_socket_listener(socket_path)
            if active_listener:
                peer_label = str(peer_pid) if peer_pid is not None else "unknown"
                if not service_active:
                    errors.append(
                        f"VPN_HELPER_SOCKET_PATH {socket_path} is already occupied by an "
                        f"active listener (PID {peer_label}). Stop the conflicting process "
                        "before installing or starting hoppii-vpn-helper.service."
                    )
                else:
                    expected_pid = _positive_pid(active_service_pid)
                    if (
                        expected_pid is None
                        or peer_pid is None
                        or peer_pid != expected_pid
                    ):
                        errors.append(
                            f"VPN_HELPER_SOCKET_PATH {socket_path} is occupied by an active "
                            f"listener (PID {peer_label}) that does not match "
                            "hoppii-vpn-helper.service MainPID "
                            f"({active_service_pid!r}); refusing to stop a working service "
                            "for an unrelated listener."
                        )

    if not any("VPN_HELPER_CB_STATE_PATH" in error for error in errors):
        cb_state_path: str | None = None
        cb_path_was_implicit = False
        if "VPN_HELPER_CB_STATE_PATH" in values:
            raw_cb_state_path = values.get("VPN_HELPER_CB_STATE_PATH")
            if isinstance(raw_cb_state_path, str):
                try:
                    cb_state_path = validate_cb_state_path(raw_cb_state_path.strip())
                except ValueError as exc:
                    errors.append(str(exc))
        elif use_default_systemd_validation or default_cb_state_path is not None:
            cb_path_was_implicit = True
            effective_default_cb_path = (
                default_cb_state_path
                if default_cb_state_path is not None
                else DEFAULT_UNIT_CB_STATE_PATH
            )
            try:
                cb_state_path = validate_cb_state_path(effective_default_cb_path)
            except ValueError as exc:
                errors.append(str(exc))

        if cb_state_path is not None:
            if use_default_systemd_validation and not (
                cb_path_was_implicit and default_cb_state_path is not None
            ):
                cb_parent = os.path.dirname(cb_state_path) or "/"
                canonical_cb_parent = os.path.realpath(cb_parent)
                allowed_cb_roots = tuple(
                    os.path.realpath(root)
                    for root in DEFAULT_ALLOWED_CB_STATE_ROOTS
                )
                raw_allowed_cb_roots = (
                    "/var/lib/hoppii-vpn-helper",
                    "/run",
                    "/var/run",
                )
                if _has_raw_dot_segments(cb_state_path):
                    errors.append(_cb_state_traversal_error(cb_state_path))
                elif (
                    not any(
                        _path_within_root(cb_parent, root)
                        for root in raw_allowed_cb_roots
                    )
                    or _is_hidden_run_user_path(cb_parent)
                    or _is_hidden_run_user_path(canonical_cb_parent)
                    or not any(
                        _path_within_root(canonical_cb_parent, root)
                        for root in allowed_cb_roots
                    )
                ):
                    errors.append(_cb_state_systemd_error(cb_parent))
            explicit_cb_path = "VPN_HELPER_CB_STATE_PATH" in values
            state_exists = os.path.lexists(cb_state_path)
            should_check_target = (
                explicit_cb_path
                or default_cb_state_path is not None
                or state_exists
            )
            target_valid = True
            if should_check_target:
                try:
                    validate_cb_state_target(cb_state_path)
                except ValueError as exc:
                    errors.append(str(exc))
                    target_valid = False
            if target_valid and (explicit_cb_path or state_exists):
                try:
                    validate_cb_state_file_contents(cb_state_path)
                except ValueError as exc:
                    errors.append(f"VPN_HELPER_CB_STATE_PATH: {exc}")
    socket_group = values.get("VPN_HELPER_SOCKET_GROUP", "").strip(" \t")
    warnings: list[str] = []
    if not _configured(socket_group):
        warnings.append(
            "VPN_HELPER_SOCKET_GROUP is unset; the socket will be root:root 0660 and "
            "non-root clients (such as the non-root user running university-fetch) cannot connect "
            "until VPN_HELPER_SOCKET_GROUP is configured."
        )
    return {
        "configured": not errors,
        "start_service": not errors,
        "errors": errors,
        "warnings": warnings,
        "service_active": bool(service_active),
    }


def _print_plan(plan: dict, service_active: bool = False) -> None:
    for error in plan["errors"]:
        print(f"ERROR: {error}", file=sys.stderr)
    if not plan["configured"]:
        print(deferred_start_guidance(service_active), file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    raw_args = list(sys.argv[1:] if argv is None else argv)
    args: list[str] = []
    service_active = False
    raw_active_service_pid: str | None = None
    index = 0
    while index < len(raw_args):
        arg = raw_args[index]
        if arg == "--service-active":
            service_active = True
            index += 1
            continue
        if arg == "--active-service-pid":
            if index + 1 >= len(raw_args):
                print(
                    "ERROR: --active-service-pid requires a positive integer value.",
                    file=sys.stderr,
                )
                return 1
            raw_active_service_pid = raw_args[index + 1]
            index += 2
            continue
        if arg.startswith("--active-service-pid="):
            raw_active_service_pid = arg.split("=", 1)[1]
            index += 1
            continue
        args.append(arg)
        index += 1
    active_service_pid: int | None = None
    if raw_active_service_pid is not None:
        trimmed_pid = raw_active_service_pid.strip()
        if not re.fullmatch(r"[0-9]+", trimmed_pid) or int(trimmed_pid) <= 0:
            print(
                "ERROR: --active-service-pid must be a positive integer.",
                file=sys.stderr,
            )
            if service_active:
                print(deferred_start_guidance(service_active), file=sys.stderr)
            return 1
        active_service_pid = int(trimmed_pid)
    if len(args) == 2 and args[0] == "check":
        try:
            values = parse_env_file(args[1])
        except (OSError, ValueError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            print(deferred_start_guidance(service_active), file=sys.stderr)
            return 1
        plan = build_install_plan(
            values,
            service_active=service_active,
            active_service_pid=active_service_pid,
        )
        _print_plan(plan, service_active=service_active)
        return 0 if plan["configured"] else 1
    if len(args) == 3 and args[0] == "get":
        try:
            values = parse_env_file(args[1])
        except (OSError, ValueError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1
        key = args[2]
        if key in _OCI_SELECTOR_KEYS:
            effective = dict(zip(_OCI_SELECTOR_KEYS, effective_oci_selectors(values)))
            print(effective.get(key) or "")
            return 0
        value = values.get(key, "")
        if is_placeholder_value(value):
            value = ""
        print(value)
        return 0
    print("Usage: install_env.py check <env-file> | get <env-file> <KEY>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
