"""Configuration for the Linux Hoppi VPN helper daemon."""

from __future__ import annotations

import grp
import ipaddress
import os
import re
import socket
import stat
import struct
from dataclasses import dataclass
from typing import Any, Callable, Mapping


DEFAULT_SOCKET_PATH = "/run/hoppii-vpn-helper.sock"
DEFAULT_SOCKET_GROUP = ""
DEFAULT_SOCKET_MODE = 0o660

DEFAULT_UNIT_CB_STATE_PATH = "/var/lib/hoppii-vpn-helper/circuit-breaker.json"

DEFAULT_VPN_HOST = "sslvpn.hosei.ac.jp"
DEFAULT_VPN_PORT = 443
DEFAULT_VPN_USERNAME = ""
REQUIRED_USERNAME_ENV = "VPN_HELPER_USERNAME"
DEFAULT_MOODLE_CIDR = "133.25.236.12/32"
DEFAULT_MOODLE_HOST = "cms.cis.k.hosei.ac.jp"
DEFAULT_MOODLE_PORT = 443
DEFAULT_OPENFORTIVPN_BIN = "/usr/bin/openfortivpn"
DEFAULT_IP_BIN = "/usr/sbin/ip"

DEFAULT_START_SECONDS = 25
DEFAULT_MAX_SESSION_SECONDS = 30 * 60  # 30-minute safety valve
DEFAULT_CB_FAILURE_THRESHOLD = 3
DEFAULT_CB_COOLDOWN_SECONDS = 15 * 60  # 15 minutes
MAX_CB_COOLDOWN_SECONDS = 365 * 24 * 60 * 60  # 1 year (keeps UTC deadline conversion safe)

_SOCKET_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_SOCKET_PATH_MAX_BYTES = 107  # Linux AF_UNIX sun_path limit including the trailing NUL.
_LOCK_FILE_SUFFIX = ".lock"
_NAME_MAX_BYTES = 255
_YOUR_PLACEHOLDER_KEYWORDS = (
    r"(?:username|user|id|secret|vault|ocid|password|student|service|client|group)"
)
_PLACEHOLDER_PATTERNS = (
    re.compile(r"^<[^<>]+>$"),
    re.compile(
        r"^(?:"
        r"your-student-id"
        r"|your[-_]" + _YOUR_PLACEHOLDER_KEYWORDS + r"(?:$|[-_.].*)"
        r"|replace[-_]with[-_].+"
        r"|replace[-_]me(?:$|[-_.].*)"
        r"|placeholder(?:$|[-_.].*)"
        r"|example[-_](?:user|secret|vault|ocid)(?:$|[-_.].*)"
        r")$",
        re.IGNORECASE,
    ),
    re.compile(r"^\.{2,}$"),
    re.compile(
        r"^ocid1\.[a-z0-9_.-]+(?:\.\.|\.)(?:"
        r"replace[-_]with[-_][a-z0-9_.-]+"
        r"|placeholder(?:$|[-_.].*)"
        r"|your[-_]" + _YOUR_PLACEHOLDER_KEYWORDS + r"(?:$|[-_.].*)"
        r"|<[^<>]+>"
        r"|\.{2,}"
        r"|replace[-_]me(?:$|[-_.].*)"
        r")$",
        re.IGNORECASE,
    ),
)
_OCI_SELECTOR_NAMES = ("OCI_VPN_SECRET_OCID", "OCI_VAULT_ID", "OCI_VPN_SECRET_NAME")
_OCI_REQUIRED_HINT = (
    "set OCI_VPN_SECRET_OCID or both OCI_VAULT_ID and OCI_VPN_SECRET_NAME"
)


class ConfigValidationError(ValueError):
    """Raised with every configuration validation error found in a mapping."""

    def __init__(self, errors: list[str]) -> None:
        self.errors = tuple(errors)
        super().__init__(" ".join(errors))


def is_placeholder_value(value: str | None) -> bool:
    """Return True only for bounded template placeholders, not ordinary names."""
    if not isinstance(value, str):
        return False
    trimmed = value.strip()
    if not trimmed:
        return False
    return any(pattern.match(trimmed) for pattern in _PLACEHOLDER_PATTERNS)


def _clean_oci_selector(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed or is_placeholder_value(trimmed):
        return None
    return trimmed


def resolve_effective_oci_selectors(
    oci_secret_ocid: str | None = None,
    oci_vault_id: str | None = None,
    oci_secret_name: str | None = None,
) -> tuple[str | None, str | None, str | None]:
    """Return effective non-placeholder OCI Vault selectors.

    Whitespace is stripped and empty or template-placeholder values become None
    so a placeholder OCI_VPN_SECRET_OCID can never shadow a usable
    OCI_VAULT_ID + OCI_VPN_SECRET_NAME pair.
    """
    return (
        _clean_oci_selector(oci_secret_ocid),
        _clean_oci_selector(oci_vault_id),
        _clean_oci_selector(oci_secret_name),
    )


def resolve_oci_selectors(
    secret_ocid: str | None = None,
    vault_id: str | None = None,
    secret_name: str | None = None,
) -> tuple[str | None, str | None, str | None]:
    """Backward-compatible alias for resolve_effective_oci_selectors."""
    return resolve_effective_oci_selectors(secret_ocid, vault_id, secret_name)


def oci_selectors_configured(
    selectors: tuple[str | None, str | None, str | None]
) -> bool:
    secret_ocid, vault_id, secret_name = selectors
    return bool(secret_ocid or (vault_id and secret_name))


def oci_selectors_have_placeholder(
    oci_secret_ocid: str | None = None,
    oci_vault_id: str | None = None,
    oci_secret_name: str | None = None,
) -> bool:
    """Return True when any raw OCI selector still contains a placeholder."""
    return any(
        isinstance(value, str) and value.strip() and is_placeholder_value(value)
        for value in (oci_secret_ocid, oci_vault_id, oci_secret_name)
    )


def oci_selectors_missing_error(
    oci_secret_ocid: str | None = None,
    oci_vault_id: str | None = None,
    oci_secret_name: str | None = None,
) -> str | None:
    """Return the shared missing-selector error, or None when configured."""
    effective = resolve_effective_oci_selectors(
        oci_secret_ocid, oci_vault_id, oci_secret_name
    )
    if oci_selectors_configured(effective):
        return None
    if oci_selectors_have_placeholder(oci_secret_ocid, oci_vault_id, oci_secret_name):
        return (
            "OCI Vault credential selectors still contain template placeholders: "
            f"{_OCI_REQUIRED_HINT} with real values."
        )
    return f"OCI Vault credential selectors are not configured: {_OCI_REQUIRED_HINT}."


def _mapping_str(mapping: Mapping[str, str], name: str) -> str:
    raw = mapping.get(name, "")
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise ValueError(f"{name} must be a string.")
    return raw.strip()


def _mapping_optional(mapping: Mapping[str, str], name: str) -> str | None:
    raw = _mapping_str(mapping, name)
    return raw or None


def _parse_int(
    mapping: Mapping[str, str],
    name: str,
    default: int,
    minimum: int = 1,
    maximum: int | None = None,
) -> int:
    raw = _mapping_str(mapping, name)
    if not raw:
        return default
    if not re.fullmatch(r"[+-]?[0-9]+", raw):
        raise ValueError(f"{name} must be an integer.")
    value = int(raw)
    if value < minimum or (maximum is not None and value > maximum):
        bounds = f"{minimum}..{maximum}" if maximum is not None else f">= {minimum}"
        raise ValueError(f"{name} must be in the range {bounds}.")
    return value


def _parse_mode(mapping: Mapping[str, str], name: str, default: int) -> int:
    raw = _mapping_str(mapping, name)
    if not raw:
        return default
    if not re.fullmatch(r"[0-7]{3,4}", raw):
        raise ValueError(
            f"{name} must be an unsigned octal permission mode with 3 or 4 digits (for example 0660)."
        )
    mode = int(raw, 8)
    if mode == 0 or (mode & ~0o777):
        raise ValueError(f"{name} must not be zero or include special permission bits.")
    if mode & 0o002:
        raise ValueError(f"{name} must not be world-writable.")
    return mode


def _parse_username(mapping: Mapping[str, str]) -> str:
    raw = _mapping_str(mapping, REQUIRED_USERNAME_ENV)
    if not raw:
        raise ValueError(
            f"{REQUIRED_USERNAME_ENV} is required: set your university VPN username "
            "(student ID) in /etc/hoppii-vpn-helper/env or the environment."
        )
    if is_placeholder_value(raw):
        raise ValueError(f"{REQUIRED_USERNAME_ENV} still contains a template placeholder.")
    return raw


def _parse_socket_path(mapping: Mapping[str, str]) -> str:
    return resolve_socket_path(env=mapping)


def _parse_cb_state_path(mapping: Mapping[str, str]) -> str | None:
    if "VPN_HELPER_CB_STATE_PATH" not in mapping:
        return None
    raw = _mapping_str(mapping, "VPN_HELPER_CB_STATE_PATH")
    if not raw:
        raise ValueError(
            "VPN_HELPER_CB_STATE_PATH must not be empty when explicitly set; omit it to "
            "use the systemd unit default or set an absolute state file path."
        )
    return validate_cb_state_path(raw)


def _parse_moodle_cidr(mapping: Mapping[str, str]) -> str:
    raw = _mapping_str(mapping, "VPN_HELPER_MOODLE_CIDR") or DEFAULT_MOODLE_CIDR
    try:
        net = ipaddress.IPv4Network(raw, strict=True)
    except ValueError:
        raise ValueError("VPN_HELPER_MOODLE_CIDR must be a nonzero IPv4 /32 address.") from None
    if net.prefixlen != 32 or net.network_address.is_unspecified:
        raise ValueError("VPN_HELPER_MOODLE_CIDR must be a nonzero IPv4 /32 address.")
    return str(net)


def _parse_trusted_cert(mapping: Mapping[str, str]) -> str | None:
    raw = _mapping_optional(mapping, "VPN_HELPER_TRUSTED_CERT")
    if raw and not re.fullmatch(r"[0-9a-fA-F]{64}", raw):
        raise ValueError("VPN_HELPER_TRUSTED_CERT must be a SHA-256 hex digest.")
    return raw


def _path_has_raw_dot_segments(path: str) -> bool:
    return any(segment in (".", "..") for segment in path.split("/"))


def _canonical_file_target(path: str) -> str:
    parent = os.path.dirname(path) or "/"
    basename = os.path.basename(path)
    return os.path.join(os.path.realpath(parent), basename)


def validate_socket_cb_state_collision(
    socket_path: str,
    cb_state_path: str | None,
    *,
    error_cls: type[Exception] = ValueError,
) -> None:
    if cb_state_path is None:
        return
    socket_target = _canonical_file_target(socket_path)
    cb_target = _canonical_file_target(cb_state_path)
    socket_lock_target = _canonical_file_target(f"{socket_path}{_LOCK_FILE_SUFFIX}")
    socket_tmp_target = _canonical_file_target(f"{socket_path}.tmp")
    if cb_target == socket_target:
        raise error_cls(
            "VPN_HELPER_CB_STATE_PATH must not resolve to the same path as "
            "VPN_HELPER_SOCKET_PATH; circuit-breaker persistence would overwrite the helper socket."
        )
    if cb_target == socket_lock_target:
        raise error_cls(
            "VPN_HELPER_CB_STATE_PATH must not resolve to the helper socket lock path "
            "(VPN_HELPER_SOCKET_PATH + '.lock'); circuit-breaker persistence would overwrite the socket lock."
        )
    if cb_target == socket_tmp_target:
        raise error_cls(
            "VPN_HELPER_CB_STATE_PATH must not resolve to a helper socket temporary suffix path."
        )


def validate_socket_path(path: str) -> str:
    if not isinstance(path, str) or not path:
        raise ValueError("VPN_HELPER_SOCKET_PATH must be a non-empty absolute path.")
    if _SOCKET_CONTROL_RE.search(path):
        raise ValueError("VPN_HELPER_SOCKET_PATH must not contain NUL or control characters.")
    if not os.path.isabs(path):
        raise ValueError("VPN_HELPER_SOCKET_PATH must be an absolute path.")
    if _path_has_raw_dot_segments(path):
        raise ValueError(
            "VPN_HELPER_SOCKET_PATH must not contain raw '.' or '..' path components "
            "(required for hoppii-vpn-helper.service visibility)."
        )
    if path.endswith("/"):
        raise ValueError(
            "VPN_HELPER_SOCKET_PATH must name a socket file, not a directory path ending in '/'."
        )
    basename = os.path.basename(path)
    if not basename or basename in (".", ".."):
        raise ValueError(
            "VPN_HELPER_SOCKET_PATH must name a socket file, not '.' or '..'."
        )
    encoded = os.fsencode(path)
    if len(encoded) > _SOCKET_PATH_MAX_BYTES:
        raise ValueError(
            f"VPN_HELPER_SOCKET_PATH must be at most {_SOCKET_PATH_MAX_BYTES} UTF-8 bytes "
            f"for a Linux Unix-domain socket (got {len(encoded)})."
        )
    lock_name = f"{basename}{_LOCK_FILE_SUFFIX}"
    if len(os.fsencode(lock_name)) > _NAME_MAX_BYTES:
        raise ValueError(
            f"VPN_HELPER_SOCKET_PATH sibling lock filename must be at most {_NAME_MAX_BYTES} bytes."
        )
    return path


def validate_cb_state_path(path: str) -> str:
    if not isinstance(path, str) or not path:
        raise ValueError("VPN_HELPER_CB_STATE_PATH must be a non-empty absolute path.")
    if _SOCKET_CONTROL_RE.search(path):
        raise ValueError(
            "VPN_HELPER_CB_STATE_PATH must not contain NUL or control characters."
        )
    if not os.path.isabs(path):
        raise ValueError("VPN_HELPER_CB_STATE_PATH must be an absolute path.")
    if _path_has_raw_dot_segments(path):
        raise ValueError(
            "VPN_HELPER_CB_STATE_PATH must not contain raw '.' or '..' path components "
            "(required for hoppii-vpn-helper.service visibility)."
        )
    if path.endswith("/"):
        raise ValueError(
            "VPN_HELPER_CB_STATE_PATH must name a state file, not a directory path ending in '/'."
        )
    basename = os.path.basename(path)
    if not basename or basename in (".", ".."):
        raise ValueError(
            "VPN_HELPER_CB_STATE_PATH must name a state file, not '.' or '..'."
        )
    return path


def validate_cb_state_target(
    cb_state_path: str,
    *,
    error_cls: type[Exception] = ValueError,
) -> None:
    """Non-mutating validation of the persistent circuit-breaker state target."""
    try:
        path = validate_cb_state_path(cb_state_path)
    except ValueError as exc:
        raise error_cls(str(exc)) from exc
    parent = os.path.dirname(path) or "/"
    basename = os.path.basename(path)
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        dir_fd = os.open(parent, flags)
    except OSError as exc:
        raise error_cls(
            f"VPN_HELPER_CB_STATE_PATH parent directory is unavailable: {parent}."
        ) from exc
    try:
        info = os.fstat(dir_fd)
        if not stat.S_ISDIR(info.st_mode):
            raise error_cls(
                f"VPN_HELPER_CB_STATE_PATH parent is not a directory: {parent}."
            )
        if info.st_uid not in (0, os.geteuid()):
            raise error_cls(
                f"VPN_HELPER_CB_STATE_PATH: refusing to use untrusted directory {parent}: "
                "directory must be owned by root or the current user."
            )
        if stat.S_IMODE(info.st_mode) & 0o022:
            raise error_cls(
                f"VPN_HELPER_CB_STATE_PATH: refusing to use untrusted directory {parent}: "
                "directory must not be group- or world-writable."
            )
        try:
            existing = os.lstat(basename, dir_fd=dir_fd)
        except FileNotFoundError:
            existing = None
        except OSError as exc:
            raise error_cls(
                f"VPN_HELPER_CB_STATE_PATH: could not inspect existing entry at {path}."
            ) from exc
        if existing is not None:
            if not stat.S_ISREG(existing.st_mode):
                raise error_cls(
                    f"VPN_HELPER_CB_STATE_PATH: refusing to use non-regular entry at "
                    f"circuit breaker state path {path}; use a regular file."
                )
            if existing.st_uid not in (0, os.geteuid()):
                raise error_cls(
                    f"VPN_HELPER_CB_STATE_PATH: refusing to use untrusted entry at {path}: "
                    "state file must be owned by root or the current user."
                )
            if stat.S_IMODE(existing.st_mode) & 0o022:
                raise error_cls(
                    f"VPN_HELPER_CB_STATE_PATH: refusing to use untrusted entry at {path}: "
                    "state file must not be group- or world-writable."
                )
    finally:
        os.close(dir_fd)


def probe_active_socket_listener(socket_path: str) -> tuple[bool, int | None]:
    """Return (active, peer_pid) without mutating the socket path.

    Missing or connection-refused sockets are free/stale. A successful connect
    identifies an active listener and reports the listening process PID via
    Linux SO_PEERCRED when available. Other connect errors are treated as
    active/uncertain so callers fail closed.
    """
    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        probe.settimeout(0.5)
        try:
            probe.connect(socket_path)
        except (FileNotFoundError, ConnectionRefusedError):
            return False, None
        except OSError:
            return True, None
        peer_pid: int | None = None
        if hasattr(socket, "SO_PEERCRED"):
            try:
                raw = probe.getsockopt(
                    socket.SOL_SOCKET,
                    socket.SO_PEERCRED,
                    struct.calcsize("iII"),
                )
                pid, _uid, _gid = struct.unpack("iII", raw)
                if isinstance(pid, int) and pid > 0:
                    peer_pid = pid
            except (OSError, struct.error):
                peer_pid = None
        return True, peer_pid
    finally:
        probe.close()


def open_trusted_socket_parent(
    socket_path: str,
    *,
    error_cls: type[Exception] = ValueError,
) -> tuple[int, str]:
    """Open and validate the socket parent directory without mutating it."""
    try:
        path = validate_socket_path(socket_path)
    except ValueError as exc:
        raise error_cls(str(exc)) from exc
    parent = os.path.dirname(path) or "/"
    basename = os.path.basename(path)
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        dir_fd = os.open(parent, flags)
    except OSError as exc:
        raise error_cls(
            f"VPN_HELPER_SOCKET_PATH parent directory is unavailable: {parent}."
        ) from exc
    try:
        info = os.fstat(dir_fd)
        if not stat.S_ISDIR(info.st_mode):
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH parent is not a directory: {parent}."
            )
        if info.st_uid not in (0, os.geteuid()):
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH: refusing to create helper socket in untrusted "
                f"directory {parent}: directory must be owned by root or the current user."
            )
        if stat.S_IMODE(info.st_mode) & 0o022:
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH: refusing to create helper socket in untrusted "
                f"directory {parent}: directory must not be group- or world-writable."
            )
    except Exception:
        os.close(dir_fd)
        raise
    return dir_fd, basename


def validate_socket_parent_dir(
    socket_path: str,
    *,
    error_cls: type[Exception] = ValueError,
) -> None:
    """Non-mutating socket startup preflight shared by installer and daemon."""
    dir_fd, basename = open_trusted_socket_parent(socket_path, error_cls=error_cls)
    try:
        try:
            existing = os.lstat(basename, dir_fd=dir_fd)
        except FileNotFoundError:
            existing = None
        except OSError as exc:
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH: could not inspect existing entry at {socket_path}."
            ) from exc
        if existing is not None and not stat.S_ISSOCK(existing.st_mode):
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH: refusing to use non-socket entry at socket path "
                f"{socket_path}; move it aside before starting the helper."
            )
        lock_name = f"{basename}{_LOCK_FILE_SUFFIX}"
        lock_path = os.path.join(os.path.dirname(socket_path) or "/", lock_name)
        try:
            lock_info = os.lstat(lock_name, dir_fd=dir_fd)
        except FileNotFoundError:
            return
        except OSError as exc:
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH: could not inspect sibling lock entry at {lock_path}."
            ) from exc
        if not stat.S_ISREG(lock_info.st_mode):
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH: refusing to use non-regular sibling lock entry at "
                f"{lock_path}; move it aside before starting the helper."
            )
        if lock_info.st_uid not in (0, os.geteuid()):
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH: refusing to use untrusted sibling lock entry at "
                f"{lock_path}: lock file must be owned by root or the current user."
            )
        if stat.S_IMODE(lock_info.st_mode) & 0o022:
            raise error_cls(
                f"VPN_HELPER_SOCKET_PATH: refusing to use untrusted sibling lock entry at "
                f"{lock_path}: lock file must not be group- or world-writable."
            )
    finally:
        os.close(dir_fd)


def resolve_socket_path(
    cli_socket_path: str | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    """Resolve the helper socket path using one shared normalization rule.

    Both the management CLI (status/stop) and daemon/installer configuration
    (serve) use this function so whitespace-padded environment values resolve
    identically without requiring daemon credentials.
    """
    if cli_socket_path is not None:
        return validate_socket_path(cli_socket_path)
    source = os.environ if env is None else env
    raw = source.get("VPN_HELPER_SOCKET_PATH")
    if raw is None:
        return DEFAULT_SOCKET_PATH
    if not isinstance(raw, str):
        raise ValueError("VPN_HELPER_SOCKET_PATH must be a string.")
    trimmed = raw.strip()
    if not trimmed:
        return DEFAULT_SOCKET_PATH
    return validate_socket_path(trimmed)


def validate_socket_group(group: str) -> str:
    if not isinstance(group, str):
        raise ValueError("VPN_HELPER_SOCKET_GROUP must be a group name string.")
    if not group:
        return ""
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in group) or "/" in group:
        raise ValueError("VPN_HELPER_SOCKET_GROUP must not contain whitespace, control characters, or '/'.")
    if "<" in group or ">" in group:
        raise ValueError("VPN_HELPER_SOCKET_GROUP must not contain template placeholder brackets.")
    if is_placeholder_value(group):
        raise ValueError(
            "VPN_HELPER_SOCKET_GROUP contains a template placeholder; set a real group name."
        )
    return group


def _oci_selectors_from_mapping(mapping: Mapping[str, str]) -> tuple[str, str, str]:
    values = [_mapping_str(mapping, name) for name in _OCI_SELECTOR_NAMES]
    return values[0], values[1], values[2]


@dataclass(frozen=True)
class HelperConfig:
    socket_path: str = DEFAULT_SOCKET_PATH
    socket_group: str = DEFAULT_SOCKET_GROUP
    socket_mode: int = DEFAULT_SOCKET_MODE

    vpn_host: str = DEFAULT_VPN_HOST
    vpn_port: int = DEFAULT_VPN_PORT
    vpn_username: str = DEFAULT_VPN_USERNAME
    trusted_cert: str | None = None

    moodle_cidr: str = DEFAULT_MOODLE_CIDR
    moodle_host: str = DEFAULT_MOODLE_HOST
    moodle_port: int = DEFAULT_MOODLE_PORT

    openfortivpn_bin: str = DEFAULT_OPENFORTIVPN_BIN
    ip_bin: str = DEFAULT_IP_BIN

    start_seconds: float = DEFAULT_START_SECONDS
    max_session_seconds: int = DEFAULT_MAX_SESSION_SECONDS
    cb_failure_threshold: int = DEFAULT_CB_FAILURE_THRESHOLD
    cb_cooldown_seconds: int = DEFAULT_CB_COOLDOWN_SECONDS

    cb_state_path: str | None = None

    oci_secret_ocid: str | None = None
    oci_vault_id: str | None = None
    oci_secret_name: str | None = None

    @classmethod
    def from_credential_env(cls) -> "HelperConfig":
        """Load only effective OCI Vault selectors for the credential worker subprocess."""
        raw_oci = _oci_selectors_from_mapping(os.environ)
        secret_ocid, vault_id, secret_name = resolve_effective_oci_selectors(*raw_oci)
        oci_error = oci_selectors_missing_error(*raw_oci)
        if oci_error is not None:
            raise ValueError(oci_error)
        return cls(
            oci_secret_ocid=secret_ocid,
            oci_vault_id=vault_id,
            oci_secret_name=secret_name,
        )

    @classmethod
    def from_mapping(
        cls,
        env: Mapping[str, str],
        *,
        group_resolver: Callable[[str], Any] | None = None,
    ) -> "HelperConfig":
        """Validate and construct a helper config from an env-style mapping.

        The installer and daemon both use this method so their validation rules
        cannot drift apart. All validation errors are collected before raising.
        """
        errors: list[str] = []

        def parse(fn: Callable[[], Any], default: Any) -> Any:
            try:
                return fn()
            except ValueError as exc:
                errors.append(str(exc))
                return default

        socket_path = parse(lambda: _parse_socket_path(env), DEFAULT_SOCKET_PATH)
        socket_group = parse(
            lambda: validate_socket_group(_mapping_str(env, "VPN_HELPER_SOCKET_GROUP")),
            DEFAULT_SOCKET_GROUP,
        )
        if socket_group:
            resolver = group_resolver or grp.getgrnam
            try:
                resolver(socket_group)
            except LookupError:
                errors.append(
                    f"VPN_HELPER_SOCKET_GROUP refers to an unknown group: {socket_group!r}"
                )
        socket_mode = parse(
            lambda: _parse_mode(env, "VPN_HELPER_SOCKET_MODE", DEFAULT_SOCKET_MODE),
            DEFAULT_SOCKET_MODE,
        )
        vpn_host = parse(
            lambda: _mapping_str(env, "VPN_HELPER_GATEWAY_HOST") or DEFAULT_VPN_HOST,
            DEFAULT_VPN_HOST,
        )
        vpn_port = parse(
            lambda: _parse_int(
                env, "VPN_HELPER_GATEWAY_PORT", DEFAULT_VPN_PORT, minimum=1, maximum=65535
            ),
            DEFAULT_VPN_PORT,
        )
        vpn_username = parse(lambda: _parse_username(env), DEFAULT_VPN_USERNAME)
        trusted_cert = parse(lambda: _parse_trusted_cert(env), None)
        moodle_cidr = parse(lambda: _parse_moodle_cidr(env), DEFAULT_MOODLE_CIDR)
        moodle_host = parse(
            lambda: _mapping_str(env, "VPN_HELPER_MOODLE_HOST") or DEFAULT_MOODLE_HOST,
            DEFAULT_MOODLE_HOST,
        )
        moodle_port = parse(
            lambda: _parse_int(
                env, "VPN_HELPER_MOODLE_PORT", DEFAULT_MOODLE_PORT, minimum=1, maximum=65535
            ),
            DEFAULT_MOODLE_PORT,
        )
        openfortivpn_bin = parse(
            lambda: _mapping_str(env, "VPN_HELPER_OPENFORTIVPN_BIN") or DEFAULT_OPENFORTIVPN_BIN,
            DEFAULT_OPENFORTIVPN_BIN,
        )
        ip_bin = parse(
            lambda: _mapping_str(env, "VPN_HELPER_IP_BIN") or DEFAULT_IP_BIN,
            DEFAULT_IP_BIN,
        )
        start_seconds = parse(
            lambda: _parse_int(
                env, "VPN_HELPER_START_SECONDS", DEFAULT_START_SECONDS, minimum=1, maximum=25
            ),
            DEFAULT_START_SECONDS,
        )
        max_session_seconds = parse(
            lambda: _parse_int(
                env, "VPN_HELPER_MAX_SESSION_SECONDS", DEFAULT_MAX_SESSION_SECONDS, minimum=5
            ),
            DEFAULT_MAX_SESSION_SECONDS,
        )
        cb_failure_threshold = parse(
            lambda: _parse_int(
                env, "VPN_HELPER_CB_THRESHOLD", DEFAULT_CB_FAILURE_THRESHOLD, minimum=1
            ),
            DEFAULT_CB_FAILURE_THRESHOLD,
        )
        cb_cooldown_seconds = parse(
            lambda: _parse_int(
                env,
                "VPN_HELPER_CB_COOLDOWN_SECONDS",
                DEFAULT_CB_COOLDOWN_SECONDS,
                minimum=1,
                maximum=MAX_CB_COOLDOWN_SECONDS,
            ),
            DEFAULT_CB_COOLDOWN_SECONDS,
        )
        cb_state_path = parse(lambda: _parse_cb_state_path(env), None)
        if cb_state_path is not None:
            try:
                validate_socket_cb_state_collision(socket_path, cb_state_path)
            except ValueError as exc:
                errors.append(str(exc))

        raw_oci = [
            parse(lambda name=name: _mapping_str(env, name), "")
            for name in _OCI_SELECTOR_NAMES
        ]
        secret_ocid, vault_id, secret_name = resolve_effective_oci_selectors(*raw_oci)
        oci_error = oci_selectors_missing_error(*raw_oci)
        if oci_error is not None:
            errors.append(oci_error)

        if errors:
            raise ConfigValidationError(errors)

        return cls(
            socket_path=socket_path,
            socket_group=socket_group,
            socket_mode=socket_mode,
            vpn_host=vpn_host,
            vpn_port=vpn_port,
            vpn_username=vpn_username,
            trusted_cert=trusted_cert,
            moodle_cidr=moodle_cidr,
            moodle_host=moodle_host,
            moodle_port=moodle_port,
            openfortivpn_bin=openfortivpn_bin,
            ip_bin=ip_bin,
            start_seconds=start_seconds,
            max_session_seconds=max_session_seconds,
            cb_failure_threshold=cb_failure_threshold,
            cb_cooldown_seconds=cb_cooldown_seconds,
            cb_state_path=cb_state_path,
            oci_secret_ocid=secret_ocid or None,
            oci_vault_id=vault_id or None,
            oci_secret_name=secret_name or None,
        )

    @classmethod
    def from_env(cls) -> "HelperConfig":
        return cls.from_mapping(os.environ)
