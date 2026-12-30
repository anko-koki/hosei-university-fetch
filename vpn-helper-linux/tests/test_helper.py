"""Unit and integration tests for the Linux Hoppi VPN helper daemon."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from hoppii_vpn_helper.circuit_breaker import AuthCircuitBreaker, validate_cb_state_file_contents
from hoppii_vpn_helper.config import (
    HelperConfig,
    is_placeholder_value,
    probe_active_socket_listener,
    resolve_effective_oci_selectors,
    resolve_oci_selectors,
    resolve_socket_path,
    validate_cb_state_path,
    validate_cb_state_target,
    validate_socket_group,
    validate_socket_parent_dir,
    validate_socket_path,
)
from hoppii_vpn_helper.credentials import (
    CredentialFetchError,
    validate_password,
    CredentialNotConfiguredError,
    fetch_password_from_oci_vault,
    get_vault_password,
)
from hoppii_vpn_helper import cli as helper_cli
from hoppii_vpn_helper import credentials as helper_credentials
from hoppii_vpn_helper import install_env as helper_install_env
from hoppii_vpn_helper.install_env import (
    build_install_plan,
    deferred_start_guidance,
    effective_oci_selectors,
    parse_env_file,
    validation_errors,
)

SYNTHETIC_OCI_SELECTOR = {
    "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
}


def _resolve_sample_group(name: str):
    if name == "sample-group":
        return SimpleNamespace(gr_gid=4321)
    raise KeyError(name)
from hoppii_vpn_helper.daemon import VpnHelperDaemon, sanitize_log_line
from hoppii_vpn_helper.process import ProcessCleanupError, capture, enable_child_subreaper, stop_process
from hoppii_vpn_helper.routing import SplitRouteManager, validate_host_cidr
from unittest.mock import AsyncMock, patch


class FakeRouteManager:
    def __init__(self) -> None:
        self.added: list[tuple[str, str]] = []
        self.removed: list[tuple[str, str]] = []

    async def add_host_route(self, cidr: str, iface: str) -> None:
        validate_host_cidr(cidr)
        self.added.append((cidr, iface))

    async def remove_host_route(self, cidr: str, iface: str) -> bool:
        validate_host_cidr(cidr)
        self.removed.append((cidr, iface))
        return True


def _make_fake_openfortivpn(tmpdir: str, script_body: str) -> str:
    path = os.path.join(tmpdir, "fake-openfortivpn")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(f"#!{sys.executable}\n{script_body}\n")
    os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


async def _send_cmd(socket_path: str, payload: dict) -> dict:
    reader, writer = await asyncio.open_unix_connection(socket_path)
    try:
        writer.write((json.dumps(payload) + "\n").encode("utf-8"))
        await writer.drain()
        line = await asyncio.wait_for(reader.readline(), timeout=5.0)
        return json.loads(line.decode("utf-8"))
    finally:
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass


async def _write(writer: asyncio.StreamWriter, payload: dict) -> None:
    writer.write((json.dumps(payload) + "\n").encode())
    await writer.drain()


async def _read(reader: asyncio.StreamReader) -> dict:
    line = await asyncio.wait_for(reader.readline(), 5)
    return json.loads(line)


def _short_socket_tempdir(prefix: str) -> tempfile.TemporaryDirectory:
    base = "/tmp"
    if not (os.path.isdir(base) and os.access(base, os.W_OK)):
        base = None
    return tempfile.TemporaryDirectory(prefix=prefix, dir=base)


class HelperUnitTests(unittest.TestCase):
    def test_validate_host_cidr_rejects_non_32(self) -> None:
        self.assertEqual(validate_host_cidr("203.0.113.12/32"), "203.0.113.12/32")
        with self.assertRaises(ValueError):
            validate_host_cidr("203.0.113.12/0")
        with self.assertRaises(ValueError):
            validate_host_cidr("203.0.113.13/16")

    def test_sanitize_log_line_redacts_secrets(self) -> None:
        out = sanitize_log_line("ERROR: failed password=mysecret topsecret123\n", ["topsecret123"])
        self.assertNotIn("mysecret", out)
        self.assertNotIn("topsecret123", out)
        self.assertIn("[REDACTED]", out)
        self.assertEqual(sanitize_log_line("secret=z", ["z"]), "secret=[REDACTED]")
        self.assertEqual(sanitize_log_line("password=two words", []), "password=[REDACTED]")

    def test_invalid_vault_password(self) -> None:
        for password in ("leading\ntext", "trailing\r\n", "mid\0text"):
            with self.subTest(password=password), self.assertRaises(CredentialFetchError):
                validate_password(password)

    def test_unconfigured_oci_vault_raises_credential_not_configured(self) -> None:
        cfg = HelperConfig(oci_secret_ocid=None, oci_vault_id=None, oci_secret_name=None)
        with self.assertRaises(CredentialNotConfiguredError) as ctx:
            fetch_password_from_oci_vault(cfg)
        self.assertIn("credential-not-configured", str(ctx.exception))

    def test_from_env_requires_explicit_username(self) -> None:
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(ValueError) as ctx:
                HelperConfig.from_env()
        self.assertIn("VPN_HELPER_USERNAME", str(ctx.exception))
        with patch.dict(os.environ, {"VPN_HELPER_USERNAME": "sample-user"}, clear=True):
            with self.assertRaisesRegex(ValueError, "OCI Vault"):
                HelperConfig.from_env()
        with patch.dict(
            os.environ,
            {"VPN_HELPER_USERNAME": "sample-user", **SYNTHETIC_OCI_SELECTOR},
            clear=True,
        ):
            cfg = HelperConfig.from_env()
        self.assertEqual(cfg.vpn_username, "sample-user")
        self.assertEqual(cfg.socket_group, "")

    def test_from_env_and_cli_serve_require_oci_vault_selectors_before_listening(self) -> None:
        with _short_socket_tempdir("hoppii-no-oci-") as tmp:
            socket_path = os.path.join(tmp, "helper.sock")
            env = {
                "VPN_HELPER_USERNAME": "sample-user",
                "VPN_HELPER_SOCKET_PATH": socket_path,
            }
            with patch.dict(os.environ, env, clear=True):
                with self.assertRaisesRegex(ValueError, "OCI Vault"):
                    HelperConfig.from_env()
            with patch.dict(os.environ, env, clear=True), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as ctx:
                    helper_cli.main(["serve"])
            self.assertNotEqual(ctx.exception.code, 0)
            self.assertFalse(os.path.exists(socket_path))
            placeholder_env = {
                **env,
                "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
            }
            with patch.dict(os.environ, placeholder_env, clear=True):
                with self.assertRaisesRegex(ValueError, "placeholder"):
                    HelperConfig.from_env()
            with patch.dict(os.environ, placeholder_env, clear=True), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as ctx:
                    helper_cli.main(["serve"])
            self.assertNotEqual(ctx.exception.code, 0)
            self.assertFalse(os.path.exists(socket_path))

    def test_circuit_breaker_trips_and_expires(self) -> None:
        now = [100.0]
        cb = AuthCircuitBreaker(threshold=3, cooldown_seconds=60, clock=lambda: now[0], wall_clock=lambda: 1700000000.0)
        self.assertFalse(cb.is_open())
        self.assertFalse(cb.record_auth_failure())
        self.assertFalse(cb.record_auth_failure())
        self.assertTrue(cb.record_auth_failure())
        self.assertTrue(cb.is_open())
        self.assertEqual(cb.to_status_dict()["consecutiveFailures"], 3)
        now[0] += 61.0
        self.assertFalse(cb.is_open())
        self.assertEqual(cb.to_status_dict()["consecutiveFailures"], 0)

    def test_cb_state_path_must_not_collide_with_socket_or_socket_lock(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        with _short_socket_tempdir("hoppii-path-collision-") as tmp:
            socket_path = os.path.join(tmp, "helper.sock")
            alias_dir = os.path.join(tmp, "alias")
            os.symlink(tmp, alias_dir)
            for cb_path in (
                socket_path,
                f"{socket_path}.lock",
                f"{socket_path}.tmp",
                os.path.join(alias_dir, "helper.sock"),
                os.path.join(alias_dir, "helper.sock.lock"),
            ):
                with self.subTest(cb_state_path=cb_path):
                    values = {
                        **base,
                        "VPN_HELPER_SOCKET_PATH": socket_path,
                        "VPN_HELPER_CB_STATE_PATH": cb_path,
                    }
                    with self.assertRaisesRegex(ValueError, "VPN_HELPER_CB_STATE_PATH must not resolve"):
                        HelperConfig.from_mapping(
                            values, group_resolver=_resolve_sample_group
                        )
                    plan = build_install_plan(
                        values,
                        _resolve_sample_group,
                        allowed_socket_roots=(tmp,),
                    )
                    self.assertFalse(plan["configured"])
                    self.assertFalse(plan["start_service"])
                    self.assertTrue(
                        any(
                            "VPN_HELPER_CB_STATE_PATH" in error
                            and "must not resolve" in error
                            for error in plan["errors"]
                        ),
                        plan["errors"],
                    )
                    cfg = HelperConfig(
                        socket_path=socket_path,
                        socket_group="",
                        socket_mode=0o600,
                        vpn_username="sample-user",
                        cb_state_path=cb_path,
                    )
                    with self.assertRaisesRegex(
                        ValueError, "VPN_HELPER_CB_STATE_PATH must not resolve"
                    ):
                        VpnHelperDaemon(cfg, route_manager=FakeRouteManager())

    def test_cb_state_preflight_validates_schema_and_implicit_unit_default(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        with _short_socket_tempdir("hoppii-cb-schema-") as tmp:
            socket_path = os.path.join(tmp, "helper.sock")
            isolated = {**base, "VPN_HELPER_SOCKET_PATH": socket_path}
            malformed_payloads = (
                "{}",
                '{"failures": 0}',
                '{"failures": "two", "open_until": null}',
                '{"failures": -1, "open_until": null}',
                '{"failures": 0, "open_until": "never"}',
                "[1, 2, 3]",
                "{not-json",
            )
            for index, payload in enumerate(malformed_payloads):
                state_path = os.path.join(tmp, f"malformed-{index}.json")
                Path(state_path).write_text(payload, encoding="utf-8")
                os.chmod(state_path, 0o600)
                with self.subTest(payload=payload):
                    with self.assertRaisesRegex(ValueError, "circuit breaker"):
                        validate_cb_state_file_contents(state_path)
                    with self.assertRaisesRegex(ValueError, "circuit breaker"):
                        AuthCircuitBreaker(state_path=state_path)
                    with self.assertRaisesRegex(ValueError, "circuit breaker"):
                        VpnHelperDaemon(
                            HelperConfig(
                                socket_path=socket_path,
                                vpn_username="sample-user",
                                cb_state_path=state_path,
                            ),
                            route_manager=FakeRouteManager(),
                        )

            bad_state = os.path.join(tmp, "malformed-0.json")
            original_mode = stat.S_IMODE(os.stat(bad_state).st_mode)
            original_bytes = Path(bad_state).read_bytes()
            with patch.object(
                helper_install_env,
                "probe_active_socket_listener",
                return_value=(False, None),
            ):
                explicit_plan = build_install_plan(
                    {**isolated, "VPN_HELPER_CB_STATE_PATH": bad_state},
                    _resolve_sample_group,
                    allowed_socket_roots=(tmp,),
                )
                self.assertFalse(explicit_plan["configured"])
                self.assertFalse(explicit_plan["start_service"])
                self.assertTrue(
                    any(
                        "VPN_HELPER_CB_STATE_PATH" in error
                        and "circuit breaker" in error.lower()
                        for error in explicit_plan["errors"]
                    ),
                    explicit_plan["errors"],
                )

                injected_bad = os.path.join(tmp, "unit-default-bad.json")
                Path(injected_bad).write_text("{}", encoding="utf-8")
                os.chmod(injected_bad, 0o600)
                implicit_bad_plan = build_install_plan(
                    isolated,
                    _resolve_sample_group,
                    allowed_socket_roots=(tmp,),
                    default_cb_state_path=injected_bad,
                )
                self.assertFalse(implicit_bad_plan["configured"])
                self.assertTrue(
                    any(
                        "VPN_HELPER_CB_STATE_PATH" in error
                        and "circuit breaker" in error.lower()
                        for error in implicit_bad_plan["errors"]
                    ),
                    implicit_bad_plan["errors"],
                )

                injected_good = os.path.join(tmp, "unit-default-good.json")
                Path(injected_good).write_text(
                    '{"failures": 2, "open_until": null}\n', encoding="utf-8"
                )
                os.chmod(injected_good, 0o600)
                implicit_good_plan = build_install_plan(
                    isolated,
                    _resolve_sample_group,
                    allowed_socket_roots=(tmp,),
                    default_cb_state_path=injected_good,
                )
                self.assertTrue(implicit_good_plan["configured"], implicit_good_plan["errors"])
                self.assertTrue(implicit_good_plan["start_service"])
            self.assertEqual(stat.S_IMODE(os.stat(bad_state).st_mode), original_mode)
            self.assertEqual(Path(bad_state).read_bytes(), original_bytes)
            self.assertFalse(os.path.exists(f"{bad_state}.lock"))

    def test_cb_state_rejects_out_of_range_timestamps(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        with _short_socket_tempdir("hoppii-cb-range-") as tmp:
            socket_path = os.path.join(tmp, "helper.sock")
            for index, deadline in enumerate((1700000000000, 1700000000000.5, -1, 1e20)):
                state_path = os.path.join(tmp, f"out-of-range-{index}.json")
                Path(state_path).write_text(
                    json.dumps({"failures": 3, "open_until": deadline}),
                    encoding="utf-8",
                )
                os.chmod(state_path, 0o600)
                with self.subTest(serialized=Path(state_path).read_text(encoding="utf-8")):
                    with self.assertRaisesRegex(ValueError, "circuit breaker"):
                        validate_cb_state_file_contents(state_path)
                    with self.assertRaisesRegex(ValueError, "circuit breaker"):
                        AuthCircuitBreaker(state_path=state_path)
                    with patch.object(
                        helper_install_env,
                        "probe_active_socket_listener",
                        return_value=(False, None),
                    ):
                        plan = build_install_plan(
                            {
                                **base,
                                "VPN_HELPER_SOCKET_PATH": socket_path,
                                "VPN_HELPER_CB_STATE_PATH": state_path,
                            },
                            _resolve_sample_group,
                            allowed_socket_roots=(tmp,),
                        )
                    self.assertFalse(plan["configured"])
                    self.assertFalse(plan["start_service"])
                    self.assertTrue(
                        any(
                            "VPN_HELPER_CB_STATE_PATH" in error
                            and "circuit breaker" in error.lower()
                            for error in plan["errors"]
                        ),
                        plan["errors"],
                    )

    def test_systemd_visibility_rejects_raw_traversal_and_symlinked_cb_parent(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        with _short_socket_tempdir("hoppii-visibility-") as tmp:
            run_link = os.path.join(tmp, "run-link")
            os.symlink("/run", run_link)
            for socket_path in (
                "/tmp/existing/../../run/test.sock",
                "/run/../tmp/test.sock",
                "/run/./test.sock",
                "/run/user/1000/test.sock",
                "/var/run/user/1000/test.sock",
                os.path.join(run_link, "test.sock"),
            ):
                with self.subTest(socket_path=socket_path), patch.object(
                    helper_install_env,
                    "probe_active_socket_listener",
                    return_value=(False, None),
                ):
                    plan = build_install_plan(
                        {**base, "VPN_HELPER_SOCKET_PATH": socket_path},
                        _resolve_sample_group,
                    )
                    self.assertFalse(plan["configured"])
                    self.assertFalse(plan["start_service"])
                    self.assertTrue(
                        any(
                            "VPN_HELPER_SOCKET_PATH" in error
                            for error in plan["errors"]
                        ),
                        plan["errors"],
                    )

            for cb_path in (
                "/tmp/existing/../../run/circuit-breaker.json",
                os.path.join(run_link, "circuit-breaker.json"),
                "/tmp/hoppii-vpn-helper/circuit-breaker.json",
                "/var/tmp/circuit-breaker.json",
                "/home/synthetic/circuit-breaker.json",
                "/root/circuit-breaker.json",
                "/run/user/1000/circuit-breaker.json",
                "/var/run/user/1000/circuit-breaker.json",
            ):
                with self.subTest(cb_state_path=cb_path), patch.object(
                    helper_install_env,
                    "probe_active_socket_listener",
                    return_value=(False, None),
                ):
                    plan = build_install_plan(
                        {**base, "VPN_HELPER_CB_STATE_PATH": cb_path},
                        _resolve_sample_group,
                    )
                    self.assertFalse(plan["configured"])
                    self.assertFalse(plan["start_service"])
                    self.assertTrue(
                        any(
                            "VPN_HELPER_CB_STATE_PATH" in error
                            and "hoppii-vpn-helper.service" in error
                            for error in plan["errors"]
                        ),
                        plan["errors"],
                    )

    def test_cli_status_and_stop_do_not_require_daemon_username(self) -> None:
        with patch.dict(
            os.environ, {"VPN_HELPER_SOCKET_PATH": "/tmp/uf-helper-test.sock"}, clear=True
        ), patch.object(helper_cli, "_send_one_shot", return_value={"type": "status"}) as send, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(helper_cli.main(["status"]), 0)
        send.assert_called_once_with("/tmp/uf-helper-test.sock", {"type": "status"})

        with patch.dict(os.environ, {}, clear=True),                 patch.object(helper_cli, "_send_one_shot", return_value={"type": "stopped"}) as send, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(helper_cli.main(["stop", "--socket-path", "/tmp/override.sock"]), 0)
        send.assert_called_once_with("/tmp/override.sock", {"type": "stop"}, timeout=20.0)

        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                helper_cli.main(["status", "--socket-path", "relative.sock"])

    def test_socket_path_validation(self) -> None:
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(resolve_socket_path(), "/run/hoppii-vpn-helper.sock")
            self.assertEqual(resolve_socket_path("/tmp/helper.sock"), "/tmp/helper.sock")
        for bad in (
            "relative.sock",
            "",
            "/tmp/bad\npath.sock",
            "/tmp/bad\0path.sock",
            "/tmp/helper/",
            "/tmp/.",
            "/tmp/..",
            "/tmp/" + "a" * 103,
            "/tmp/" + "é" * 52,
        ):
            with self.subTest(path=bad), self.assertRaisesRegex(ValueError, "VPN_HELPER_SOCKET_PATH"):
                validate_socket_path(bad)
        max_path = "/tmp/" + "a" * 102
        self.assertEqual(len(max_path), 107)
        self.assertEqual(validate_socket_path(max_path), max_path)
        with patch.dict(os.environ, {"VPN_HELPER_USERNAME": "sample-user", "VPN_HELPER_SOCKET_PATH": "relative.sock"}, clear=True):
            with self.assertRaisesRegex(ValueError, "VPN_HELPER_SOCKET_PATH"):
                HelperConfig.from_env()

    def test_socket_path_normalization_shared_between_serve_and_cli(self) -> None:
        padded = "  /run/hoppii-vpn-helper.sock  "
        env = {
            "VPN_HELPER_USERNAME": "sample-user",
            **SYNTHETIC_OCI_SELECTOR,
            "VPN_HELPER_SOCKET_PATH": padded,
        }
        cfg = HelperConfig.from_mapping(env, group_resolver=_resolve_sample_group)
        self.assertEqual(cfg.socket_path, "/run/hoppii-vpn-helper.sock")
        self.assertEqual(
            resolve_socket_path(env={"VPN_HELPER_SOCKET_PATH": padded}),
            "/run/hoppii-vpn-helper.sock",
        )
        self.assertEqual(
            resolve_socket_path(env={"VPN_HELPER_SOCKET_PATH": "   "}),
            "/run/hoppii-vpn-helper.sock",
        )
        whitespace_cfg = HelperConfig.from_mapping(
            {**env, "VPN_HELPER_SOCKET_PATH": "   "},
            group_resolver=_resolve_sample_group,
        )
        self.assertEqual(whitespace_cfg.socket_path, "/run/hoppii-vpn-helper.sock")
        with patch.dict(os.environ, {"VPN_HELPER_SOCKET_PATH": padded}, clear=True):
            self.assertEqual(resolve_socket_path(), "/run/hoppii-vpn-helper.sock")
            with patch.object(
                helper_cli, "_send_one_shot", return_value={"type": "status"}
            ) as send, contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(helper_cli.main(["status"]), 0)
            send.assert_called_once_with(
                "/run/hoppii-vpn-helper.sock", {"type": "status"}
            )
            with patch.object(
                helper_cli, "_send_one_shot", return_value={"type": "stopped"}
            ) as send, contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(helper_cli.main(["stop"]), 0)
            send.assert_called_once_with(
                "/run/hoppii-vpn-helper.sock", {"type": "stop"}, timeout=20.0
            )

    def test_socket_group_validation(self) -> None:
        self.assertEqual(validate_socket_group(""), "")
        self.assertEqual(validate_socket_group("sample-group"), "sample-group")
        for bad in ("<your-group>", "YOUR_GROUP", "your-client-group", "bad group", "bad\tgroup", "bad/group"):
            with self.subTest(group=bad), self.assertRaisesRegex(ValueError, "VPN_HELPER_SOCKET_GROUP"):
                validate_socket_group(bad)
        with patch.dict(
            os.environ,
            {"VPN_HELPER_USERNAME": "sample-user", "VPN_HELPER_SOCKET_GROUP": "<your-service-user-group>"},
            clear=True,
        ):
            with self.assertRaisesRegex(ValueError, "VPN_HELPER_SOCKET_GROUP"):
                HelperConfig.from_env()

    def test_strict_socket_mode_validation(self) -> None:
        for bad in ("-0660", "0o660", "06600", "000", "0000", "0666", "4660", "1777", "888", "abc"):
            with self.subTest(mode=bad), patch.dict(
                os.environ,
                {
                    "VPN_HELPER_USERNAME": "sample-user",
                    **SYNTHETIC_OCI_SELECTOR,
                    "VPN_HELPER_SOCKET_MODE": bad,
                },
                clear=True,
            ):
                with self.assertRaisesRegex(ValueError, "VPN_HELPER_SOCKET_MODE"):
                    HelperConfig.from_env()
        for raw, expected in (("0660", 0o660), ("600", 0o600), ("0640", 0o640)):
            with self.subTest(mode=raw), patch.dict(
                os.environ,
                {
                    "VPN_HELPER_USERNAME": "sample-user",
                    **SYNTHETIC_OCI_SELECTOR,
                    "VPN_HELPER_SOCKET_MODE": raw,
                },
                clear=True,
            ):
                self.assertEqual(HelperConfig.from_env().socket_mode, expected)

    def test_strict_numeric_env_validation(self) -> None:
        cases = [
            ("VPN_HELPER_GATEWAY_PORT", "65535", ["0", "65536", "-1", "abc", "443.0"], 443),
            ("VPN_HELPER_MOODLE_PORT", "80", ["0", "65536", "1.5", "http"], 80),
            ("VPN_HELPER_START_SECONDS", "25", ["0", "26", "-5", "ten"], 25),
            ("VPN_HELPER_MAX_SESSION_SECONDS", "5", ["4", "0", "abc"], 1800),
            ("VPN_HELPER_CB_THRESHOLD", "1", ["0", "-1", "x"], 3),
            ("VPN_HELPER_CB_COOLDOWN_SECONDS", "60", ["0", "-2", "y"], 900),
        ]
        for name, good, bad_values, expected in cases:
            with self.subTest(name=name, value=good), patch.dict(
                os.environ,
                {"VPN_HELPER_USERNAME": "sample-user", **SYNTHETIC_OCI_SELECTOR, name: good},
                clear=True,
            ):
                cfg = HelperConfig.from_env()
                fields = {
                    "VPN_HELPER_GATEWAY_PORT": "vpn_port",
                    "VPN_HELPER_MOODLE_PORT": "moodle_port",
                    "VPN_HELPER_START_SECONDS": "start_seconds",
                    "VPN_HELPER_MAX_SESSION_SECONDS": "max_session_seconds",
                    "VPN_HELPER_CB_THRESHOLD": "cb_failure_threshold",
                    "VPN_HELPER_CB_COOLDOWN_SECONDS": "cb_cooldown_seconds",
                }
                self.assertEqual(getattr(cfg, fields[name]), int(good))
            for bad in bad_values:
                with self.subTest(name=name, value=bad), patch.dict(
                    os.environ,
                    {"VPN_HELPER_USERNAME": "sample-user", **SYNTHETIC_OCI_SELECTOR, name: bad},
                    clear=True,
                ):
                    with self.assertRaisesRegex(ValueError, name):
                        HelperConfig.from_env()
        with patch.dict(
            os.environ,
            {"VPN_HELPER_USERNAME": "sample-user", **SYNTHETIC_OCI_SELECTOR},
            clear=True,
        ):
            default_cfg = HelperConfig.from_env()
            self.assertEqual(default_cfg.vpn_port, 443)
            self.assertEqual(default_cfg.start_seconds, 25)
            self.assertEqual(default_cfg.max_session_seconds, 1800)

    def test_cb_cooldown_upper_bound_is_enforced(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            **SYNTHETIC_OCI_SELECTOR,
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        huge = "1000000000000"
        with self.assertRaisesRegex(ValueError, "VPN_HELPER_CB_COOLDOWN_SECONDS"):
            HelperConfig.from_mapping(
                {**base, "VPN_HELPER_CB_COOLDOWN_SECONDS": huge},
                group_resolver=_resolve_sample_group,
            )
        with self.assertRaisesRegex(ValueError, "VPN_HELPER_CB_COOLDOWN_SECONDS"):
            AuthCircuitBreaker(cooldown_seconds=int(huge))
        plan = build_install_plan(
            {**base, "VPN_HELPER_CB_COOLDOWN_SECONDS": huge},
            _resolve_sample_group,
        )
        self.assertFalse(plan["configured"])
        self.assertFalse(plan["start_service"])
        self.assertTrue(
            any(
                "VPN_HELPER_CB_COOLDOWN_SECONDS" in error
                for error in plan["errors"]
            ),
            plan["errors"],
        )

    def test_install_env_validation_and_deferred_start_plan(self) -> None:
        env_example = ROOT / "systemd" / "env.example"
        template_values = parse_env_file(env_example)
        template_plan = build_install_plan(template_values, _resolve_sample_group)
        self.assertFalse(template_plan["configured"])
        self.assertFalse(template_plan["start_service"])
        self.assertTrue(any("VPN_HELPER_USERNAME" in err for err in template_plan["errors"]))
        self.assertTrue(any("OCI Vault" in err for err in template_plan["errors"]))
        self.assertTrue(any("VPN_HELPER_SOCKET_GROUP" in w for w in template_plan["warnings"]))

        configured = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        plan_kwargs: dict = {}
        plan_values_suffix: dict = {}
        if not sys.platform.startswith("linux"):
            plan_tmp = _short_socket_tempdir("hoppii-install-plan-")
            self.addCleanup(plan_tmp.cleanup)
            plan_kwargs["allowed_socket_roots"] = (plan_tmp.name,)
            plan_values_suffix["VPN_HELPER_SOCKET_PATH"] = os.path.join(
                plan_tmp.name, "helper.sock"
            )

        def with_plan_paths(values: dict) -> dict:
            return {**values, **plan_values_suffix}

        with patch.object(
            helper_install_env,
            "probe_active_socket_listener",
            return_value=(False, None),
        ):
            ready_plan = build_install_plan(
                with_plan_paths(configured), _resolve_sample_group, **plan_kwargs
            )
            pair_configured = {
                "VPN_HELPER_USERNAME": "sample-user",
                "OCI_VAULT_ID": "ocid1.vault.oc1.example.test",
                "OCI_VPN_SECRET_NAME": "sample-secret",
            }
            pair_plan = build_install_plan(
                with_plan_paths(pair_configured), _resolve_sample_group, **plan_kwargs
            )
        self.assertTrue(ready_plan["configured"])
        self.assertTrue(ready_plan["start_service"])
        self.assertEqual(ready_plan["warnings"], [])
        self.assertTrue(pair_plan["configured"])

        for values in (
            {**configured, "VPN_HELPER_USERNAME": "<YOUR_USERNAME>"},
            {**configured, "VPN_HELPER_USERNAME": ""},
            {**configured, "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.REPLACE_ME"},
            {
                "VPN_HELPER_USERNAME": "sample-user",
                "OCI_VAULT_ID": "ocid1.vault.oc1.example.REPLACE_ME",
                "OCI_VPN_SECRET_NAME": "sample-secret",
            },
        ):
            with self.subTest(values=values):
                plan = build_install_plan(
                    with_plan_paths(values), _resolve_sample_group, **plan_kwargs
                )
                self.assertFalse(plan["configured"])
                self.assertFalse(plan["start_service"])
                self.assertTrue(plan["errors"])

        self.assertEqual(validation_errors(configured, _resolve_sample_group), [])
        self.assertTrue(any("placeholder" in e for e in validation_errors({
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "<REPLACE_WITH_SECRET_OCID>",
        }, _resolve_sample_group)))

        with _short_socket_tempdir("hoppii-env-test-") as tmp:
            marker = os.path.join(tmp, "executed")
            env_path = os.path.join(tmp, "env")
            with open(env_path, "w", encoding="utf-8") as fh:
                fh.write(
                    "# comment\n"
                    f"VPN_HELPER_USERNAME=$(touch {marker})\n"
                    'OCI_VPN_SECRET_OCID="ocid1.vaultsecret.oc1.example.test"\n'
                )
            values = parse_env_file(env_path)
            self.assertFalse(os.path.exists(marker))
            self.assertTrue(values["VPN_HELPER_USERNAME"].startswith("$(touch "))
            self.assertEqual(values["OCI_VPN_SECRET_OCID"], "ocid1.vaultsecret.oc1.example.test")
            with open(env_path, "a", encoding="utf-8") as fh:
                fh.write("NOT A VALID LINE\n")
            with self.assertRaises(ValueError):
                parse_env_file(env_path)

        install_script = (ROOT / "install.sh").read_text(encoding="utf-8")
        check_pos = install_script.index("install_env.py\" check")
        stop_pos = install_script.index("systemctl stop hoppii-vpn-helper.service")
        restart_pos = install_script.index("systemctl restart hoppii-vpn-helper.service")
        self.assertLess(check_pos, stop_pos)
        self.assertLess(check_pos, restart_pos)
        self.assertIn("VPN_HELPER_SOCKET_GROUP is unset", install_script)
        self.assertIn("systemctl enable --now hoppii-vpn-helper.service", install_script)

    def test_install_env_rejects_invalid_daemon_config_and_env_syntax(self) -> None:
        configured = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        invalid_cases = (
            ("VPN_HELPER_SOCKET_GROUP", "missing-group-uf-test"),
            ("VPN_HELPER_SOCKET_MODE", "0666"),
            ("VPN_HELPER_GATEWAY_PORT", "70000"),
            ("VPN_HELPER_GATEWAY_PORT", "not-a-port"),
            ("VPN_HELPER_MOODLE_PORT", "0"),
            ("VPN_HELPER_SOCKET_PATH", "relative.sock"),
        )
        for key, bad_value in invalid_cases:
            with self.subTest(key=key, value=bad_value):
                plan = build_install_plan({**configured, key: bad_value}, _resolve_sample_group)
                self.assertFalse(plan["configured"])
                self.assertFalse(plan["start_service"])
                self.assertTrue(any(key in error for error in plan["errors"]), plan["errors"])

        missing_group_plan = build_install_plan(
            {**configured, "VPN_HELPER_SOCKET_GROUP": "missing-group-uf-test"}
        )
        self.assertFalse(missing_group_plan["start_service"])
        self.assertTrue(any("VPN_HELPER_SOCKET_GROUP" in e for e in missing_group_plan["errors"]))

        with self.assertRaisesRegex(ValueError, "VPN_HELPER_SOCKET_GROUP"):
            HelperConfig.from_mapping(
                {**configured, "VPN_HELPER_SOCKET_GROUP": "missing-group-uf-test"},
                group_resolver=_resolve_sample_group,
            )

        with _short_socket_tempdir("hoppii-env-syntax-") as tmp:
            env_path = os.path.join(tmp, "env")
            bad_contents = (
                'VPN_HELPER_USERNAME="unterminated\n',
                "VPN_HELPER_USERNAME='unterminated\n",
                'VPN_HELPER_USERNAME=unterminated"\n',
                "VPN_HELPER_USERNAME=unterminated'\n",
                'VPN_HELPER_USERNAME="mismatched\'\n',
                "VPN_HELPER_USERNAME=sample\\\n",
                "VPN_HELPER_USERNAME=foo\\bar\n",
                'VPN_HELPER_USERNAME="synthetic_user\\"\n',
                'VPN_HELPER_USERNAME="foo"bar\n',
                'VPN_HELPER_USERNAME=foo"bar\n',
                "VPN_HELPER_USERNAME='foo'bar'\n",
                "VPN_HELPER_USERNAME='foo\\bar'\n",
                'VPN_HELPER_USERNAME="foo\\qbar"\n',
                'VPN_HELPER_USERNAME="foo" trailing\n',
                "VPN_HELPER_USERNAME=sam\x00ple\n",
                "VPN_HELPER_USERNAME=sam\x01ple\n",
            )
            for content in bad_contents:
                with self.subTest(content=repr(content)):
                    Path(env_path).write_text(content, encoding="utf-8")
                    with self.assertRaises(ValueError):
                        parse_env_file(env_path)

            Path(env_path).write_text(
                "# comment\n"
                "UNQUOTED=foo_bar-1\n"
                "SINGLE='single value with spaces'\n"
                'DOUBLE="double \\"quoted\\" and \\\\ slash"\n'
                'EMPTY_DOUBLE=""\n',
                encoding="utf-8",
            )
            parsed = parse_env_file(env_path)
            self.assertEqual(parsed["UNQUOTED"], "foo_bar-1")
            self.assertEqual(parsed["SINGLE"], "single value with spaces")
            self.assertEqual(parsed["DOUBLE"], 'double "quoted" and \\ slash')
            self.assertEqual(parsed["EMPTY_DOUBLE"], "")

            Path(env_path).write_text(
                "UNQUOTED=ok\n"
                'VPN_HELPER_USERNAME="foo"bar\n',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "line 2"):
                parse_env_file(env_path)
            Path(env_path).write_text(
                'VPN_HELPER_USERNAME="synthetic_user\\"\n', encoding="utf-8"
            )
            with self.assertRaisesRegex(ValueError, "line 1"):
                parse_env_file(env_path)

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux-only vpn-helper test")
    def test_install_plan_requires_systemd_visible_writable_socket_roots(self) -> None:
        configured = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        for path in (
            "/opt/test-helper.sock",
            "/tmp/test-helper.sock",
            "/var/tmp/test-helper.sock",
            "/etc/test-helper.sock",
        ):
            with self.subTest(path=path):
                plan = build_install_plan(
                    {**configured, "VPN_HELPER_SOCKET_PATH": path},
                    _resolve_sample_group,
                )
                self.assertFalse(plan["configured"])
                self.assertFalse(plan["start_service"])
                errors = " ".join(plan["errors"])
                self.assertIn("hoppii-vpn-helper.service", errors)
                self.assertIn("ProtectSystem=strict", errors)
                self.assertIn("PrivateTmp=true", errors)
                self.assertIn("/run", errors)

        for path in (
            "/run/hoppii-vpn-helper.sock",
            "/var/run/hoppii-vpn-helper.sock",
        ):
            with self.subTest(path=path), patch.object(
                helper_install_env,
                "probe_active_socket_listener",
                return_value=(False, None),
            ):
                plan = build_install_plan(
                    {**configured, "VPN_HELPER_SOCKET_PATH": path},
                    _resolve_sample_group,
                )
                self.assertTrue(plan["configured"], plan["errors"])
                self.assertTrue(plan["start_service"])

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux-only vpn-helper test")
    def test_install_plan_rejects_hidden_and_symlinked_socket_parents(self) -> None:
        configured = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        with _short_socket_tempdir("hoppii-hidden-socket-") as tmp:
            run_link = os.path.join(tmp, "run-link")
            os.symlink("/run", run_link)
            rejected_paths = [
                "/run/user/test.sock",
                "/run/user/1000/test.sock",
                "/var/run/user/1000/test.sock",
                os.path.join(run_link, "hoppii-vpn-helper.sock"),
            ]
            for path in rejected_paths:
                with self.subTest(path=path):
                    plan = build_install_plan(
                        {**configured, "VPN_HELPER_SOCKET_PATH": path},
                        _resolve_sample_group,
                    )
                    self.assertFalse(plan["configured"])
                    self.assertFalse(plan["start_service"])
                    errors = " ".join(plan["errors"])
                    self.assertIn("VPN_HELPER_SOCKET_PATH", errors)
                    self.assertIn("hoppii-vpn-helper.service", errors)

        for path in (
            "/run/hoppii-vpn-helper.sock",
            "/var/run/hoppii-vpn-helper.sock",
        ):
            with self.subTest(path=path), patch.object(
                helper_install_env,
                "probe_active_socket_listener",
                return_value=(False, None),
            ):
                plan = build_install_plan(
                    {**configured, "VPN_HELPER_SOCKET_PATH": path},
                    _resolve_sample_group,
                )
                self.assertTrue(plan["configured"], plan["errors"])
                self.assertTrue(plan["start_service"])

    def test_circuit_breaker_state_path_validation_and_target_checks(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        with self.assertRaisesRegex(ValueError, "VPN_HELPER_CB_STATE_PATH must not be empty"):
            HelperConfig.from_mapping(
                {**base, "VPN_HELPER_CB_STATE_PATH": ""},
                group_resolver=_resolve_sample_group,
            )
        with self.assertRaisesRegex(ValueError, "VPN_HELPER_CB_STATE_PATH must not be empty"):
            HelperConfig.from_mapping(
                {**base, "VPN_HELPER_CB_STATE_PATH": "   "},
                group_resolver=_resolve_sample_group,
            )
        default_cfg = HelperConfig.from_mapping(base, group_resolver=_resolve_sample_group)
        self.assertIsNone(default_cfg.cb_state_path)
        for bad in (
            "relative.json",
            "/var/lib/hoppii-vpn-helper/",
            "/var/lib/hoppii-vpn-helper/.",
            "/var/lib/hoppii-vpn-helper/..",
            "/var/lib/bad\nstate.json",
        ):
            with self.subTest(path=bad):
                with self.assertRaisesRegex(ValueError, "VPN_HELPER_CB_STATE_PATH"):
                    validate_cb_state_path(bad)
                plan = build_install_plan(
                    {**base, "VPN_HELPER_CB_STATE_PATH": bad},
                    _resolve_sample_group,
                    allowed_socket_roots=("/run",),
                )
                self.assertFalse(plan["configured"])

        with _short_socket_tempdir("hoppii-cb-state-") as tmp:
            isolated = {
                **base,
                "VPN_HELPER_SOCKET_PATH": os.path.join(tmp, "helper.sock"),
            }
            env_path = os.path.join(tmp, "env")
            Path(env_path).write_text(
                "VPN_HELPER_USERNAME=sample-user\n"
                "OCI_VPN_SECRET_OCID=ocid1.vaultsecret.oc1.example.test\n"
                "VPN_HELPER_CB_STATE_PATH=\n",
                encoding="utf-8",
            )
            values = parse_env_file(env_path)
            self.assertEqual(values["VPN_HELPER_CB_STATE_PATH"], "")
            with contextlib.redirect_stderr(io.StringIO()):
                rc = helper_install_env.main(["check", env_path])
            self.assertNotEqual(rc, 0)
            plan = build_install_plan(
                {**isolated, "VPN_HELPER_CB_STATE_PATH": ""},
                _resolve_sample_group,
                allowed_socket_roots=(tmp,),
            )
            self.assertFalse(plan["configured"])
            self.assertTrue(
                any("VPN_HELPER_CB_STATE_PATH" in error for error in plan["errors"])
            )

            state_dir = os.path.join(tmp, "state-dir")
            os.mkdir(state_dir)
            plan = build_install_plan(
                {**isolated, "VPN_HELPER_CB_STATE_PATH": state_dir},
                _resolve_sample_group,
                allowed_socket_roots=(tmp,),
            )
            self.assertFalse(plan["configured"])
            self.assertTrue(any("non-regular" in error for error in plan["errors"]))
            with self.assertRaisesRegex(ValueError, "non-regular"):
                validate_cb_state_target(state_dir)
            with self.assertRaisesRegex(ValueError, "non-regular"):
                VpnHelperDaemon(
                    HelperConfig(
                        socket_path=os.path.join(tmp, "helper.sock"),
                        vpn_username="sample-user",
                        cb_state_path=state_dir,
                    ),
                    route_manager=FakeRouteManager(),
                )

            target_file = os.path.join(tmp, "state-target.json")
            Path(target_file).write_text("{}", encoding="utf-8")
            state_link = os.path.join(tmp, "state-link.json")
            os.symlink(target_file, state_link)
            plan = build_install_plan(
                {**isolated, "VPN_HELPER_CB_STATE_PATH": state_link},
                _resolve_sample_group,
                allowed_socket_roots=(tmp,),
            )
            self.assertFalse(plan["configured"])
            self.assertTrue(any("non-regular" in error for error in plan["errors"]))
            with self.assertRaisesRegex(ValueError, "non-regular"):
                validate_cb_state_target(state_link)
            with self.assertRaisesRegex(ValueError, "non-regular"):
                VpnHelperDaemon(
                    HelperConfig(
                        socket_path=os.path.join(tmp, "helper.sock"),
                        vpn_username="sample-user",
                        cb_state_path=state_link,
                    ),
                    route_manager=FakeRouteManager(),
                )

            writable_file = os.path.join(tmp, "writable.json")
            Path(writable_file).write_text(
                '{"failures": 0, "open_until": null}\n', encoding="utf-8"
            )
            os.chmod(writable_file, 0o660)
            with self.assertRaisesRegex(ValueError, "group- or world-writable"):
                validate_cb_state_target(writable_file)
            os.chmod(writable_file, 0o600)
            validate_cb_state_target(writable_file)
            plan = build_install_plan(
                {**isolated, "VPN_HELPER_CB_STATE_PATH": writable_file},
                _resolve_sample_group,
                allowed_socket_roots=(tmp,),
            )
            self.assertTrue(plan["configured"], plan["errors"])

            for path in (
                os.path.join(tmp, "state.json"),
                "/run/user/1000/circuit-breaker.json",
                "/opt/hoppii-vpn-helper/circuit-breaker.json",
                "/tmp/hoppii-vpn-helper/circuit-breaker.json",
            ):
                with self.subTest(default_systemd_path=path), patch.object(
                    helper_install_env,
                    "probe_active_socket_listener",
                    return_value=(False, None),
                ):
                    plan = build_install_plan(
                        {**base, "VPN_HELPER_CB_STATE_PATH": path},
                        _resolve_sample_group,
                    )
                    self.assertFalse(plan["configured"])
                    self.assertFalse(plan["start_service"])
                    self.assertTrue(
                        any(
                            "VPN_HELPER_CB_STATE_PATH" in error
                            and "hoppii-vpn-helper.service" in error
                            for error in plan["errors"]
                        ),
                        plan["errors"],
                    )

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux-only vpn-helper test")
    def test_install_plan_active_listener_requires_matching_service_pid(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        with _short_socket_tempdir("hoppii-active-listener-") as tmp:
            socket_path = os.path.join(tmp, "helper.sock")
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(socket_path)
            listener.listen(128)
            try:
                active, peer_pid = probe_active_socket_listener(socket_path)
                self.assertTrue(active)
                self.assertEqual(peer_pid, os.getpid())

                plan = build_install_plan(
                    {**base, "VPN_HELPER_SOCKET_PATH": socket_path},
                    _resolve_sample_group,
                    allowed_socket_roots=(tmp,),
                )
                self.assertFalse(plan["configured"])
                self.assertFalse(plan["start_service"])
                errors = " ".join(plan["errors"])
                self.assertIn("VPN_HELPER_SOCKET_PATH", errors)
                self.assertIn("active listener", errors)

                for bad_pid in (None, 0, -1, os.getpid() + 123456):
                    with self.subTest(active_service_pid=bad_pid):
                        plan = build_install_plan(
                            {**base, "VPN_HELPER_SOCKET_PATH": socket_path},
                            _resolve_sample_group,
                            service_active=True,
                            active_service_pid=bad_pid,
                            allowed_socket_roots=(tmp,),
                        )
                        self.assertFalse(plan["configured"])
                        self.assertFalse(plan["start_service"])
                        errors = " ".join(plan["errors"])
                        self.assertIn("VPN_HELPER_SOCKET_PATH", errors)
                        self.assertIn("active listener", errors)

                plan = build_install_plan(
                    {**base, "VPN_HELPER_SOCKET_PATH": socket_path},
                    _resolve_sample_group,
                    service_active=True,
                    active_service_pid=os.getpid(),
                    allowed_socket_roots=(tmp,),
                )
                self.assertTrue(plan["configured"], plan["errors"])
                self.assertTrue(plan["start_service"])
            finally:
                listener.close()

            stale_path = os.path.join(tmp, "stale.sock")
            stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                stale.bind(stale_path)
            finally:
                stale.close()
            self.assertEqual(probe_active_socket_listener(stale_path), (False, None))
            plan = build_install_plan(
                {**base, "VPN_HELPER_SOCKET_PATH": stale_path},
                _resolve_sample_group,
                allowed_socket_roots=(tmp,),
            )
            self.assertTrue(plan["configured"], plan["errors"])
            self.assertTrue(plan["start_service"])

            with patch.object(
                helper_install_env,
                "build_install_plan",
                return_value={
                    "configured": True,
                    "start_service": True,
                    "errors": [],
                    "warnings": [],
                    "service_active": True,
                },
            ) as plan_mock:
                env_path = os.path.join(tmp, "env")
                Path(env_path).write_text(
                    "VPN_HELPER_USERNAME=sample-user\n"
                    "OCI_VPN_SECRET_OCID=ocid1.vaultsecret.oc1.example.test\n",
                    encoding="utf-8",
                )
                rc = helper_install_env.main(
                    [
                        "check",
                        env_path,
                        "--service-active",
                        "--active-service-pid",
                        "4321",
                    ]
                )
                self.assertEqual(rc, 0)
                self.assertEqual(
                    plan_mock.call_args.kwargs["active_service_pid"], 4321
                )
                self.assertTrue(plan_mock.call_args.kwargs["service_active"])

        install_script = (ROOT / "install.sh").read_text(encoding="utf-8")
        self.assertIn(
            "systemctl show -p MainPID --value hoppii-vpn-helper.service",
            install_script,
        )
        self.assertIn("--active-service-pid", install_script)

    def test_parse_env_file_enforces_systemd_ascii_syntax(self) -> None:
        with _short_socket_tempdir("hoppii-env-unicode-") as tmp:
            env_path = os.path.join(tmp, "env")
            bad_contents = (
                ("nbsp prefix", "\u00a0VPN_HELPER_USERNAME=sample-user\n"),
                ("noncharacter u+ffff", "VPN_HELPER_USERNAME=sample\uffffuser\n"),
                ("noncharacter u+fdd0", "VPN_HELPER_USERNAME=sample\ufdd0user\n"),
                ("astral noncharacter", "VPN_HELPER_USERNAME=sample\U0001fffeuser\n"),
                (
                    "u+2028 separator",
                    f"VPN_HELPER_USERNAME=sample-user\u2028OCI_VAULT_ID=ocid1.vault.oc1.example.test\n",
                ),
                ("u+0085 separator", "VPN_HELPER_USERNAME=sample-user\u0085OCI_VAULT_ID=x\n"),
                ("stray cr", "VPN_HELPER_USERNAME=sample-user\rOCI_VAULT_ID=x\n"),
                ("noncharacter in comment", "# comment\uffff\nVPN_HELPER_USERNAME=sample-user\n"),
                ("nbsp in comment", "#\u00a0comment\nVPN_HELPER_USERNAME=sample-user\n"),
            )
            for label, content in bad_contents:
                with self.subTest(label=label):
                    Path(env_path).write_bytes(content.encode("utf-8"))
                    with self.assertRaises(ValueError):
                        parse_env_file(env_path)

            Path(env_path).write_bytes(
                (
                    "  \t# ascii-spaced comment\t \n"
                    "  VPN_HELPER_USERNAME = sample-user  \n"
                    "\tOCI_VPN_SECRET_OCID\t=\t\"ocid1.vaultsecret.oc1.example.test\"\n"
                    "UNQUOTED= foo bar \n"
                    "CRLF_KEY=crlf-value\r\n"
                ).encode("utf-8")
            )
            parsed = parse_env_file(env_path)
            self.assertEqual(parsed["VPN_HELPER_USERNAME"], "sample-user")
            self.assertEqual(parsed["OCI_VPN_SECRET_OCID"], "ocid1.vaultsecret.oc1.example.test")
            self.assertEqual(parsed["UNQUOTED"], "foo bar")
            self.assertEqual(parsed["CRLF_KEY"], "crlf-value")

    def test_install_plan_and_daemon_reject_unusable_socket_paths_and_parents(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }

        def daemon_for(path: str) -> VpnHelperDaemon:
            return VpnHelperDaemon(
                HelperConfig(
                    socket_path=path,
                    socket_group="",
                    socket_mode=0o600,
                    vpn_username="sample-user",
                ),
                route_manager=FakeRouteManager(),
            )

        with _short_socket_tempdir("hoppii-sock-") as tmp:
            group_dir = os.path.join(tmp, "group-writable")
            os.mkdir(group_dir)
            os.chmod(group_dir, 0o770)
            try:
                group_socket = os.path.join(group_dir, "helper.sock")
                plan = build_install_plan(
                    {**base, "VPN_HELPER_SOCKET_PATH": group_socket},
                    _resolve_sample_group,
                    allowed_socket_roots=(tmp,),
                )
                self.assertFalse(plan["configured"])
                self.assertFalse(plan["start_service"])
                self.assertTrue(any("untrusted directory" in e for e in plan["errors"]))
                with self.assertRaisesRegex(RuntimeError, "untrusted directory"):
                    asyncio.run(daemon_for(group_socket).start_server())
                with self.assertRaisesRegex(ValueError, "untrusted directory"):
                    validate_socket_parent_dir(group_socket)
                self.assertFalse(os.path.exists(group_socket))
            finally:
                os.chmod(group_dir, 0o700)

            slash_socket = os.path.join(tmp, "directory-only") + "/"
            plan = build_install_plan(
                {**base, "VPN_HELPER_SOCKET_PATH": slash_socket},
                _resolve_sample_group,
            )
            self.assertFalse(plan["configured"])
            self.assertFalse(plan["start_service"])
            self.assertTrue(any("directory" in e for e in plan["errors"]))
            with self.assertRaisesRegex(RuntimeError, "VPN_HELPER_SOCKET_PATH"):
                asyncio.run(daemon_for(slash_socket).start_server())

            for dot_socket in (
                os.path.join(tmp, "subdir", "."),
                os.path.join(tmp, "subdir", ".."),
            ):
                with self.subTest(path=dot_socket):
                    plan = build_install_plan(
                        {**base, "VPN_HELPER_SOCKET_PATH": dot_socket},
                        _resolve_sample_group,
                    )
                    self.assertFalse(plan["start_service"])
                    with self.assertRaisesRegex(ValueError, "VPN_HELPER_SOCKET_PATH"):
                        validate_socket_path(dot_socket)

            long_socket = os.path.join(tmp, "a" * 110)
            self.assertGreater(len(long_socket.encode("utf-8")), 107)
            plan = build_install_plan(
                {**base, "VPN_HELPER_SOCKET_PATH": long_socket},
                _resolve_sample_group,
            )
            self.assertFalse(plan["configured"])
            self.assertFalse(plan["start_service"])
            self.assertTrue(any("107" in e for e in plan["errors"]))
            with self.assertRaisesRegex(RuntimeError, "107"):
                asyncio.run(daemon_for(long_socket).start_server())
            self.assertFalse(os.path.exists(long_socket))

            regular_socket = os.path.join(tmp, "regular.sock")
            Path(regular_socket).write_text("keep-me", encoding="utf-8")
            plan = build_install_plan(
                {**base, "VPN_HELPER_SOCKET_PATH": regular_socket},
                _resolve_sample_group,
                allowed_socket_roots=(tmp,),
            )
            self.assertFalse(plan["configured"])
            self.assertFalse(plan["start_service"])
            self.assertTrue(any("non-socket" in e for e in plan["errors"]))
            with self.assertRaisesRegex(ValueError, "non-socket"):
                validate_socket_parent_dir(regular_socket)
            with self.assertRaisesRegex(RuntimeError, "non-socket"):
                asyncio.run(daemon_for(regular_socket).start_server())
            self.assertEqual(Path(regular_socket).read_text(encoding="utf-8"), "keep-me")

            symlink_socket = os.path.join(tmp, "symlink.sock")
            os.symlink(regular_socket, symlink_socket)
            plan = build_install_plan(
                {**base, "VPN_HELPER_SOCKET_PATH": symlink_socket},
                _resolve_sample_group,
                allowed_socket_roots=(tmp,),
            )
            self.assertFalse(plan["start_service"])
            self.assertTrue(any("non-socket" in e for e in plan["errors"]))
            with self.assertRaisesRegex(RuntimeError, "non-socket"):
                asyncio.run(daemon_for(symlink_socket).start_server())
            self.assertTrue(os.path.islink(symlink_socket))

            # A stale socket is valid preflight input (startup replaces it under lock).
            stale_path = os.path.join(tmp, "stale.sock")
            stale = __import__("socket").socket(
                __import__("socket").AF_UNIX, __import__("socket").SOCK_STREAM
            )
            try:
                stale.bind(stale_path)
            finally:
                stale.close()
            plan = build_install_plan(
                {**base, "VPN_HELPER_SOCKET_PATH": stale_path},
                _resolve_sample_group,
                allowed_socket_roots=(tmp,),
            )
            self.assertTrue(plan["configured"], plan["errors"])
            self.assertTrue(plan["start_service"])
            validate_socket_parent_dir(stale_path)

    def test_deferred_upgrade_remediation_differs_for_active_service(self) -> None:
        with _short_socket_tempdir("hoppii-remediation-") as tmp:
            env_path = os.path.join(tmp, "env")
            Path(env_path).write_text(
                "VPN_HELPER_USERNAME=sample-user\n"
                "OCI_VPN_SECRET_OCID=ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid\n",
                encoding="utf-8",
            )
            fresh_err = io.StringIO()
            with contextlib.redirect_stderr(fresh_err):
                rc = helper_install_env.main(["check", env_path])
            fresh_output = fresh_err.getvalue()
            self.assertNotEqual(rc, 0)
            self.assertIn(
                "sudo systemctl enable --now hoppii-vpn-helper.service", fresh_output
            )
            self.assertNotIn("systemctl restart", fresh_output)
            self.assertNotIn("already active", fresh_output)

            for args in (
                ["check", env_path, "--service-active"],
                ["check", "--service-active", env_path],
            ):
                with self.subTest(args=args):
                    active_err = io.StringIO()
                    with contextlib.redirect_stderr(active_err):
                        rc = helper_install_env.main(args)
                    active_output = active_err.getvalue()
                    self.assertNotEqual(rc, 0)
                    self.assertIn("already active", active_output)
                    self.assertIn(
                        "previously installed helper process and environment",
                        active_output,
                    )
                    self.assertIn(
                        "sudo systemctl enable hoppii-vpn-helper.service && "
                        "sudo systemctl restart hoppii-vpn-helper.service",
                        active_output,
                    )
                    self.assertNotIn("enable --now", active_output)

            plan = build_install_plan(
                {"VPN_HELPER_USERNAME": "sample-user"},
                _resolve_sample_group,
                service_active=True,
            )
            self.assertTrue(plan["service_active"])
            self.assertIn("restart", deferred_start_guidance(True))
            self.assertNotIn("enable --now", deferred_start_guidance(True))
            self.assertIn("enable --now", deferred_start_guidance(False))

        install_script = (ROOT / "install.sh").read_text(encoding="utf-8")
        self.assertIn(
            "systemctl is-active --quiet hoppii-vpn-helper.service", install_script
        )
        self.assertIn("--service-active", install_script)
        self.assertIn("systemctl restart hoppii-vpn-helper.service", install_script)
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn("sudo systemctl enable --now hoppii-vpn-helper.service", readme)
        self.assertIn(
            "sudo systemctl enable hoppii-vpn-helper.service && "
            "sudo systemctl restart hoppii-vpn-helper.service",
            readme,
        )

    def test_install_script_requires_python_3_11_before_system_changes(self) -> None:
        install_script_path = ROOT / "install.sh"
        install_script = install_script_path.read_text(encoding="utf-8")
        version_check = "sys.version_info >= (3, 11)"
        check_pos = install_script.index(version_check)
        self.assertLess(check_pos, install_script.index("EUID"))
        self.assertLess(check_pos, install_script.index("verify_root_paths /opt"))
        self.assertLess(check_pos, install_script.index("install -d -o root"))
        self.assertIn(
            'PYTHON_BIN="${VPN_HELPER_INSTALL_PYTHON:-/usr/bin/python3}"',
            install_script,
        )
        self.assertEqual(install_script.count("/usr/bin/python3"), 1)
        self.assertIn('"${PYTHON_BIN}" -I -c', install_script)
        self.assertNotIn("command -v python3", install_script)
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn("Python 3.11", readme)

        def write_stub(path: Path, *, mode: str) -> Path:
            marker = path.with_suffix(".invoked")
            path.write_text(
                f"#!{sys.executable}\n"
                "import sys\n"
                "from pathlib import Path\n"
                "args = sys.argv[1:]\n"
                f"marker = Path({str(marker)!r})\n"
                "with marker.open('a', encoding='utf-8') as fh:\n"
                "    fh.write(' '.join(args) + '\\n')\n"
                "is_version_check = any('sys.version_info >= (3, 11)' in arg for arg in args)\n"
                f"mode = {mode!r}\n"
                "if mode == 'old':\n"
                "    if is_version_check:\n"
                "        print('3.9.6', file=sys.stderr)\n"
                "        raise SystemExit(1)\n"
                "    print('unexpected old stub invocation: ' + ' '.join(args), file=sys.stderr)\n"
                "    raise SystemExit(1)\n"
                "if mode == 'path-312':\n"
                "    if is_version_check:\n"
                "        raise SystemExit(0)\n"
                "    print('PATH python3 must not be used: ' + ' '.join(args), file=sys.stderr)\n"
                "    raise SystemExit(1)\n"
                "if mode == 'broken-path':\n"
                "    print('broken PATH python3 must not be used: ' + ' '.join(args), file=sys.stderr)\n"
                "    raise SystemExit(97)\n"
                "if mode == 'valid':\n"
                "    if is_version_check:\n"
                "        raise SystemExit(0)\n"
                "    print('reached root-only checks', file=sys.stderr)\n"
                "    raise SystemExit(98)\n"
                "raise SystemExit(99)\n",
                encoding="utf-8",
            )
            path.chmod(0o755)
            return marker

        def run_install(
            python_bin: str | None,
            path_prefix: Path,
        ) -> subprocess.CompletedProcess[str]:
            env = {
                **os.environ,
                "PATH": f"{path_prefix}{os.pathsep}{os.environ.get('PATH', '')}",
            }
            if python_bin is None:
                env.pop("VPN_HELPER_INSTALL_PYTHON", None)
            else:
                env["VPN_HELPER_INSTALL_PYTHON"] = python_bin
            return subprocess.run(
                ["bash", str(install_script_path)],
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )

        with _short_socket_tempdir("hoppii-python-3-") as tmp:
            root = Path(tmp)

            # A newer python3 earlier on PATH must not mask an older validated
            # interpreter.
            case1 = root / "old-cannot-be-masked"
            case1.mkdir()
            path_marker1 = write_stub(case1 / "python3", mode="path-312")
            old_stub = case1 / "old-python"
            old_marker = write_stub(old_stub, mode="old")
            result = run_install(str(old_stub), case1)
            output = result.stdout + result.stderr
            self.assertEqual(result.returncode, 1, output)
            self.assertIn("3.11", output)
            self.assertIn(str(old_stub), output)
            self.assertNotIn("Please run as root", output)
            self.assertTrue(old_marker.exists(), "validated interpreter was not invoked")
            self.assertFalse(path_marker1.exists(), "PATH python3 must not be used")

            # A missing validated interpreter path must fail cleanly even when
            # PATH contains a Python 3.12+ stub.
            case2 = root / "missing-python"
            case2.mkdir()
            path_marker2 = write_stub(case2 / "python3", mode="path-312")
            missing = case2 / "does-not-exist-python3"
            result = run_install(str(missing), case2)
            output = result.stdout + result.stderr
            self.assertEqual(result.returncode, 1, output)
            self.assertIn("3.11", output)
            self.assertIn(str(missing), output)
            self.assertNotIn("Please run as root", output)
            self.assertFalse(path_marker2.exists(), "PATH python3 must not be used")

            # A valid validated interpreter must pass the version check while a
            # broken python3 earlier on PATH is never executed, then reach the
            # root check without making filesystem changes.
            case3 = root / "valid-overrides-path"
            case3.mkdir()
            broken_path_marker = write_stub(case3 / "python3", mode="broken-path")
            valid_stub = case3 / "valid-python"
            valid_marker = write_stub(valid_stub, mode="valid")
            result = run_install(str(valid_stub), case3)
            output = result.stdout + result.stderr
            self.assertFalse(
                broken_path_marker.exists(),
                "broken PATH python3 must not be executed",
            )
            self.assertNotIn("broken PATH python3 must not be used", output)
            self.assertTrue(valid_marker.exists(), "validated interpreter was not invoked")
            valid_invocations = valid_marker.read_text(encoding="utf-8").splitlines()
            self.assertTrue(
                any(version_check in line for line in valid_invocations),
                valid_invocations,
            )
            if os.geteuid() != 0:
                self.assertEqual(result.returncode, 1, output)
                self.assertIn("Please run as root", output)
            else:
                # Running as root passes the root check; the stub stops at the
                # next Python invocation before any filesystem change occurs.
                self.assertEqual(result.returncode, 98, output)
                self.assertIn("reached root-only checks", output)

    def test_shipped_env_example_vault_placeholders_fail_validation(self) -> None:
        example_values: dict[str, str] = {}
        for line in (ROOT / "systemd" / "env.example").read_text(encoding="utf-8").splitlines():
            candidate = line.strip()
            if candidate.startswith("# OCI_"):
                candidate = candidate[1:].strip()
                key, value = candidate.split("=", 1)
                example_values[key] = value
        self.assertEqual(
            set(example_values),
            {"OCI_VPN_SECRET_OCID", "OCI_VAULT_ID", "OCI_VPN_SECRET_NAME"},
        )
        for key, value in example_values.items():
            with self.subTest(key=key):
                self.assertTrue(is_placeholder_value(value), key)

        combined = {"VPN_HELPER_USERNAME": "sample-user", **example_values}
        plan = build_install_plan(combined, _resolve_sample_group)
        self.assertFalse(plan["configured"])
        self.assertFalse(plan["start_service"])
        self.assertTrue(any("placeholder" in e.lower() for e in plan["errors"]))

        valid_vault = "ocid1.vault.oc1.example.test"
        valid_secret = "sample-secret"
        for values in (
            {
                "VPN_HELPER_USERNAME": "sample-user",
                "OCI_VAULT_ID": example_values["OCI_VAULT_ID"],
                "OCI_VPN_SECRET_NAME": valid_secret,
            },
            {
                "VPN_HELPER_USERNAME": "sample-user",
                "OCI_VAULT_ID": valid_vault,
                "OCI_VPN_SECRET_NAME": example_values["OCI_VPN_SECRET_NAME"],
            },
        ):
            with self.subTest(values=values):
                plan = build_install_plan(values, _resolve_sample_group)
                self.assertFalse(plan["start_service"])
                self.assertTrue(any("placeholder" in e.lower() for e in plan["errors"]))

        # A retained placeholder OCI_VPN_SECRET_OCID must not block a valid pair.
        paired = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": example_values["OCI_VPN_SECRET_OCID"],
            "OCI_VAULT_ID": valid_vault,
            "OCI_VPN_SECRET_NAME": valid_secret,
        }
        with patch.object(
            helper_install_env,
            "probe_active_socket_listener",
            return_value=(False, None),
        ):
            if sys.platform.startswith("linux"):
                paired_plan = build_install_plan(paired, _resolve_sample_group)
            else:
                with _short_socket_tempdir("hoppii-vault-plan-") as root:
                    paired_plan = build_install_plan(
                        {
                            **paired,
                            "VPN_HELPER_SOCKET_PATH": os.path.join(root, "helper.sock"),
                        },
                        _resolve_sample_group,
                        allowed_socket_roots=(root,),
                    )
        self.assertTrue(paired_plan["start_service"])

    def test_placeholder_detector_and_oci_selector_precedence(self) -> None:
        for placeholder in (
            "<YOUR_SECRET>",
            "YOUR_GROUP",
            "your-student-id",
            "your-service-user-group",
            "replace_with_vpn_secret_name",
            "REPLACE_ME",
            "placeholder",
            "...",
            "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
            "ocid1.vaultsecret.oc1.example.REPLACE_ME_WECLASS",
        ):
            with self.subTest(placeholder=placeholder):
                self.assertTrue(is_placeholder_value(placeholder))
        for ordinary in (
            "replace_metadata",
            "my_replacement_secret",
            "example-secretariat",
            "example-userdata",
            "your-userdata",
            "placeholdered",
            "sample-secret",
            "ocid1.vaultsecret.oc1.example.test",
            "ocid1.vaultsecret.oc1.ap-tokyo-1.amaaaaaaexampleexampleexampleexampleexampleexample",
        ):
            with self.subTest(ordinary=ordinary):
                self.assertFalse(is_placeholder_value(ordinary))

        self.assertEqual(
            resolve_oci_selectors(
                "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
                "ocid1.vault.oc1.example.test",
                "replace_metadata",
            ),
            (None, "ocid1.vault.oc1.example.test", "replace_metadata"),
        )
        cfg = HelperConfig.from_mapping(
            {
                "VPN_HELPER_USERNAME": "sample-user",
                "OCI_VAULT_ID": "ocid1.vault.oc1.example.test",
                "OCI_VPN_SECRET_NAME": "replace_metadata",
            },
            group_resolver=_resolve_sample_group,
        )
        self.assertEqual(cfg.oci_secret_name, "replace_metadata")

        calls: list[tuple[str, dict]] = []

        class FakeSecretsClient:
            def __init__(self, *_args, **_kwargs) -> None:
                pass

            def get_secret_bundle(self, **kwargs):
                calls.append(("ocid", kwargs))
                raise AssertionError("placeholder OCID must not be sent to OCI Vault")

            def get_secret_bundle_by_name(self, **kwargs):
                calls.append(("name", kwargs))
                encoded = base64.b64encode(b"vault-password").decode("ascii")
                return SimpleNamespace(
                    data=SimpleNamespace(
                        secret_bundle_content=SimpleNamespace(content=encoded)
                    )
                )

        fake_oci = SimpleNamespace(
            auth=SimpleNamespace(
                signers=SimpleNamespace(
                    InstancePrincipalsSecurityTokenSigner=lambda: object()
                )
            ),
            secrets=SimpleNamespace(SecretsClient=FakeSecretsClient),
        )
        shadowed = HelperConfig(
            oci_secret_ocid="ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
            oci_vault_id="ocid1.vault.oc1.example.test",
            oci_secret_name="replace_metadata",
        )
        with patch.dict(sys.modules, {"oci": fake_oci}):
            password = fetch_password_from_oci_vault(shadowed)
        self.assertEqual(password, "vault-password")
        self.assertEqual(
            calls,
            [("name", {"secret_name": "replace_metadata", "vault_id": "ocid1.vault.oc1.example.test"})],
        )

        placeholder_only = HelperConfig(
            oci_secret_ocid="ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid"
        )
        with self.assertRaises(CredentialNotConfiguredError) as ctx:
            fetch_password_from_oci_vault(placeholder_only)
        self.assertIn("placeholder", str(ctx.exception).lower())

        explicit_placeholder = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
            "OCI_VAULT_ID": "ocid1.vault.oc1.example.test",
            "OCI_VPN_SECRET_NAME": "sample-secret",
        }
        paired_cfg = HelperConfig.from_mapping(
            explicit_placeholder, group_resolver=_resolve_sample_group
        )
        self.assertIsNone(paired_cfg.oci_secret_ocid)
        self.assertEqual(paired_cfg.oci_vault_id, "ocid1.vault.oc1.example.test")
        self.assertEqual(paired_cfg.oci_secret_name, "sample-secret")
        self.assertEqual(
            resolve_effective_oci_selectors(
                explicit_placeholder["OCI_VPN_SECRET_OCID"],
                explicit_placeholder["OCI_VAULT_ID"],
                explicit_placeholder["OCI_VPN_SECRET_NAME"],
            ),
            (None, "ocid1.vault.oc1.example.test", "sample-secret"),
        )
        self.assertEqual(
            effective_oci_selectors(explicit_placeholder),
            (None, "ocid1.vault.oc1.example.test", "sample-secret"),
        )

        # Placeholder-only OCI_VPN_SECRET_OCID fails consistently across all paths.
        placeholder_only_values = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
        }
        plan = build_install_plan(placeholder_only_values, _resolve_sample_group)
        self.assertFalse(plan["configured"])
        self.assertFalse(plan["start_service"])
        self.assertTrue(any("placeholder" in err.lower() for err in plan["errors"]))
        with self.assertRaisesRegex(ValueError, "placeholder"):
            HelperConfig.from_mapping(
                placeholder_only_values, group_resolver=_resolve_sample_group
            )
        with patch.dict(os.environ, placeholder_only_values, clear=True):
            with self.assertRaisesRegex(ValueError, "placeholder"):
                HelperConfig.from_env()
            with self.assertRaisesRegex(ValueError, "placeholder"):
                HelperConfig.from_credential_env()
        with self.assertRaises(CredentialNotConfiguredError) as ctx:
            fetch_password_from_oci_vault(placeholder_only)
        self.assertIn("placeholder", str(ctx.exception).lower())
        with self.assertRaises(CredentialNotConfiguredError) as ctx:
            asyncio.run(get_vault_password(placeholder_only))
        self.assertIn("placeholder", str(ctx.exception).lower())

    def test_vault_worker_does_not_require_username_env(self) -> None:
        selectors = {
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "OCI_VAULT_ID": "ocid1.vault.oc1.example.test",
            "OCI_VPN_SECRET_NAME": "sample-secret",
        }
        with patch.dict(os.environ, selectors, clear=True):
            cfg = HelperConfig.from_credential_env()
            self.assertEqual(cfg.oci_secret_ocid, selectors["OCI_VPN_SECRET_OCID"])
            self.assertEqual(cfg.oci_vault_id, selectors["OCI_VAULT_ID"])
            self.assertEqual(cfg.oci_vpn_secret_name if hasattr(cfg, "oci_vpn_secret_name") else cfg.oci_secret_name, "sample-secret")
            self.assertEqual(cfg.vpn_username, "")
            self.assertFalse(
                "VPN_HELPER_USERNAME" in os.environ,
                "VPN_HELPER_USERNAME must not be present in the credential worker environment",
            )
            with patch.object(helper_credentials, "get_vpn_password", return_value="dummy-secret") as provider, \
                    contextlib.redirect_stdout(io.StringIO()) as stdout:
                helper_credentials._worker()
            provider.assert_called_once()
            self.assertEqual(json.loads(stdout.getvalue()), {"password": "dummy-secret"})
            self.assertEqual(provider.call_args.args[0].oci_secret_ocid, selectors["OCI_VPN_SECRET_OCID"])

        explicit = HelperConfig(
            vpn_username="sample-user",
            oci_secret_ocid="ocid1.vaultsecret.oc1.example.test",
        )
        with patch.dict(
            os.environ, {"VPN_HELPER_USERNAME": "synthetic-inherited-user"}
        ), patch.object(
            helper_credentials, "capture", new=AsyncMock(return_value=(0, '{"password": "dummy-secret"}', b""))
        ) as capture_mock:
            self.assertIn("VPN_HELPER_USERNAME", os.environ)
            password = asyncio.run(get_vault_password(explicit))
        self.assertEqual(password, "dummy-secret")
        passed_env = capture_mock.await_args.kwargs["env"]
        self.assertFalse(
            "VPN_HELPER_USERNAME" in passed_env,
            "VPN_HELPER_USERNAME must not be forwarded to the worker environment",
        )
        self.assertEqual(passed_env.get("OCI_VPN_SECRET_OCID"), explicit.oci_secret_ocid)

        paired = HelperConfig(
            vpn_username="sample-user",
            oci_secret_ocid="ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
            oci_vault_id="ocid1.vault.oc1.example.test",
            oci_secret_name="sample-secret",
        )
        with patch.dict(os.environ, {}, clear=True), patch.object(
            helper_credentials, "capture", new=AsyncMock(return_value=(0, '{"password": "dummy-secret"}', b""))
        ) as capture_mock:
            password = asyncio.run(get_vault_password(paired))
        self.assertEqual(password, "dummy-secret")
        paired_env = capture_mock.await_args.kwargs["env"]
        self.assertEqual(paired_env.get("OCI_VPN_SECRET_OCID"), "")
        self.assertEqual(paired_env.get("OCI_VAULT_ID"), "ocid1.vault.oc1.example.test")
        self.assertEqual(paired_env.get("OCI_VPN_SECRET_NAME"), "sample-secret")
        with patch.dict(
            os.environ,
            {
                "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1..replace_with_vpn_secret_ocid",
                "OCI_VAULT_ID": "ocid1.vault.oc1.example.test",
                "OCI_VPN_SECRET_NAME": "sample-secret",
            },
            clear=True,
        ):
            worker_cfg = HelperConfig.from_credential_env()
        self.assertIsNone(worker_cfg.oci_secret_ocid)
        self.assertEqual(worker_cfg.oci_vault_id, "ocid1.vault.oc1.example.test")
        self.assertEqual(worker_cfg.oci_secret_name, "sample-secret")


class HelperDaemonTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._tmpdir = _short_socket_tempdir("hoppii-vpn-test-")
        self.tmpdir = self._tmpdir.name
        self.socket_path = os.path.join(self.tmpdir, "helper.sock")

    async def asyncTearDown(self) -> None:
        self._tmpdir.cleanup()

    async def wait_for_state(self, state: str, **fields) -> dict:
        async with asyncio.timeout(5):
            while True:
                status = await _send_cmd(self.socket_path, {"type": "status"})
                if status["state"] == state and all(status[k] == v for k, v in fields.items()):
                    return status
                await asyncio.sleep(0.02)

    async def test_start_reservation_cancels_on_stop_eof_and_shutdown(self) -> None:
        for action in ("stop", "eof", "shutdown", "deadline"):
            with self.subTest(action=action):
                pending = asyncio.Event()
                cancelled = asyncio.Event()

                async def credentials(cfg):
                    pending.set()
                    try:
                        await asyncio.Future()
                    finally:
                        cancelled.set()

                cfg = HelperConfig(socket_path=self.socket_path, socket_group="", vpn_username="sample-user",
                                   moodle_cidr="203.0.113.12/32",
                                   start_seconds=0.5 if action == "deadline" else 10)
                routes = FakeRouteManager()
                daemon = VpnHelperDaemon(cfg, credential_provider=credentials, route_manager=routes)
                await daemon.start_server()
                reader, writer = await asyncio.open_unix_connection(self.socket_path)
                try:
                    await _write(writer, {"type": "start", "owner": "first"})
                    await asyncio.wait_for(pending.wait(), 5)
                    await self.wait_for_state("connecting", pid=None, running=True)
                    dup = await _send_cmd(self.socket_path, {"type": "start"})
                    self.assertEqual(dup["code"], "SESSION_ACTIVE")
                    if action == "stop":
                        await _write(writer, {"type": "stop_owned"})
                        self.assertEqual((await _read(reader))["type"], "stopped")
                        self.assertEqual((await _read(reader))["code"], "START_CANCELLED")
                    elif action == "eof":
                        writer.close()
                        await writer.wait_closed()
                    elif action == "shutdown":
                        await asyncio.wait_for(daemon.shutdown(), 3)
                        self.assertEqual((await _read(reader))["code"], "START_CANCELLED")
                    else:
                        self.assertEqual((await _read(reader))["code"], "START_FAILED")
                    await asyncio.wait_for(cancelled.wait(), 3)
                    if action != "shutdown":
                        await self.wait_for_state("error" if action == "deadline" else "disconnected")
                    self.assertEqual(routes.added, [])
                finally:
                    writer.close()
                    await writer.wait_closed()
                    await daemon.shutdown()

    async def test_shutdown_reports_stopping_to_node_client_until_route_teardown(self) -> None:
        removing = asyncio.Event()
        finish_removal = asyncio.Event()
        routes = FakeRouteManager()
        remove = routes.remove_host_route

        async def hold_removal(cidr, iface):
            removing.set()
            await finish_removal.wait()
            return await remove(cidr, iface)

        routes.remove_host_route = hold_removal
        binary = _make_fake_openfortivpn(self.tmpdir, """
import sys, time
sys.stdin.readline()
iface = next(arg.split("=")[1] for arg in sys.argv if arg.startswith("--pppd-ifname="))
print(f"INFO:   Interface {iface} is UP.", flush=True)
print("INFO:   Tunnel is up and running.", flush=True)
time.sleep(60)
""")
        cfg = HelperConfig(socket_path=self.socket_path, socket_group="", vpn_username="sample-user", moodle_cidr="203.0.113.12/32", openfortivpn_bin=binary)
        daemon = VpnHelperDaemon(cfg, credential_provider=AsyncMock(return_value="test-pw"), route_manager=routes)
        await daemon.start_server()
        _, writer = await asyncio.open_unix_connection(self.socket_path)
        shutdown = None
        try:
            await _write(writer, {"type": "start"})
            await self.wait_for_state("connected", running=True)
            shutdown = asyncio.create_task(daemon.shutdown())
            await asyncio.wait_for(removing.wait(), 5)
            await self.wait_for_state("stopping", running=True)
            self.assertEqual((await _send_cmd(self.socket_path, {"type": "attach"}))["code"], "SERVICE_STOPPING")
            self.assertEqual((await _send_cmd(self.socket_path, {"type": "start"}))["code"], "START_CANCELLED")

            # Exercise the real Node socket client with a successful TLS probe
            # while the real daemon shutdown is waiting for route removal.
            rc, _, stderr = await capture(
                "node", "--input-type=module", "-e", """
import assert from "node:assert/strict";
const { createMoodleVpnFallback, createVpnHelperClient } = await import(process.argv[2]);
const vpn = createMoodleVpnFallback({
  helperClient: createVpnHelperClient({ socketPath: process.argv[1] }),
  probe: async () => "203.0.113.14",
  routeCommand: () => assert.fail("Stopping helper cannot be treated as absent"),
});
await assert.rejects(vpn.withMoodleFallback(() => assert.fail("VPN is still tearing down")),
  error => error.details?.reason === "session_stopping");
""", self.socket_path, (ROOT.parent / "src/core/vpn.mjs").as_uri(), timeout=5,
            )
            self.assertEqual(rc, 0, stderr.decode())
        finally:
            finish_removal.set()
            writer.close()
            await writer.wait_closed()
            if shutdown is None:
                await daemon.shutdown()
            else:
                await shutdown
        self.assertEqual(routes.removed, routes.added)
        self.assertFalse(os.path.exists(self.socket_path))

    async def test_custom_gateway_accepts_normal_node_start_request(self) -> None:
        capture_file = os.path.join(self.tmpdir, "gateway-argv.json")
        binary = _make_fake_openfortivpn(
            self.tmpdir,
            f"""
import json, sys, time
_ = sys.stdin.readline()
with open({capture_file!r}, "w", encoding="utf-8") as fh:
    json.dump(sys.argv[1:], fh)
iface = next(arg.split("=")[1] for arg in sys.argv if arg.startswith("--pppd-ifname="))
print(f"INFO:   Interface {{iface}} is UP.", flush=True)
print("INFO:   Tunnel is up and running.", flush=True)
time.sleep(30)
""",
        )
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            vpn_username="sample-user",
            vpn_host="vpn.example.invalid",
            vpn_port=8443,
            moodle_cidr="203.0.113.12/32",
            socket_mode=0o600,
            openfortivpn_bin=binary,
        )
        daemon = VpnHelperDaemon(
            cfg,
            credential_provider=AsyncMock(return_value="sample-pw"),
            route_manager=FakeRouteManager(),
        )
        await daemon.start_server()
        try:
            rc, stdout, stderr = await capture(
                "node",
                "--input-type=module",
                "-e",
                """
const { createMoodleVpnFallback, createVpnHelperClient } = await import(process.argv[2]);
const vpn = createMoodleVpnFallback({
  helperClient: createVpnHelperClient({ socketPath: process.argv[1] }),
  platform: "linux",
  vpnMode: "helper",
  probe: (() => { let calls = 0; return async () => ++calls >= 2; })(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
  connectTimeoutMs: 5000,
  probeIntervalMs: 20,
  idleTimeoutMs: 0,
});
const result = await vpn.withMoodleFallback(async () => "connected-ok");
if (result !== "connected-ok") process.exit(2);
process.stdout.write("connected-ok");
await vpn.close?.();
process.exit(0);
""",
                self.socket_path,
                (ROOT.parent / "src/core/vpn.mjs").as_uri(),
                timeout=10,
            )
            self.assertEqual(rc, 0, stderr.decode())
            self.assertEqual(stdout.decode(), "connected-ok")
            with open(capture_file, "r", encoding="utf-8") as fh:
                argv = json.load(fh)
            self.assertIn("vpn.example.invalid:8443", argv)
            status = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertIn(status["state"], ("connected", "disconnecting", "disconnected"))
        finally:
            await daemon.shutdown()

    async def test_capture_propagates_failure_to_reap_on_timeout(self) -> None:
        async def hang():
            await asyncio.Future()

        proc = SimpleNamespace(returncode=None, communicate=hang)
        with patch("hoppii_vpn_helper.process.asyncio.create_subprocess_exec", return_value=proc), \
                patch("hoppii_vpn_helper.process.stop_process", return_value=False) as stop:
            with self.assertRaises(ProcessCleanupError):
                await capture("test-worker", timeout=0.01)
        stop.assert_awaited_once_with(proc)

    async def test_unreaped_vault_worker_causes_stop_failed_and_blocks_restart(self) -> None:
        started = asyncio.Event()

        async def hang():
            started.set()
            await asyncio.Future()

        proc = SimpleNamespace(returncode=None, communicate=hang)
        cfg = HelperConfig(socket_path=self.socket_path, socket_group="", vpn_username="sample-user", moodle_cidr="203.0.113.12/32", oci_secret_ocid="ocid1.vaultsecret.oc1.example.vpn")
        daemon = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        await daemon.start_server()
        reader, writer = await asyncio.open_unix_connection(self.socket_path)
        try:
            with patch("hoppii_vpn_helper.process.asyncio.create_subprocess_exec", return_value=proc) as launch, \
                    patch("hoppii_vpn_helper.process.stop_process", return_value=False) as stop:
                await _write(writer, {"type": "start"})
                await asyncio.wait_for(started.wait(), 5)
                await _write(writer, {"type": "stop_owned"})
                self.assertEqual((await _read(reader))["code"], "STOP_FAILED")
                status = await self.wait_for_state("error", running=False, cleanupFailed=True)
                self.assertIn("OCI credential lookup process could not be reaped", status["lastError"])
                self.assertEqual((await _send_cmd(self.socket_path, {"type": "start"}))["code"], "START_FAILED")
                launch.assert_awaited_once()
                stop.assert_awaited_once_with(proc)
        finally:
            writer.close()
            await writer.wait_closed()
            await daemon.shutdown()

    @unittest.skipUnless(sys.platform == "linux", "Linux subreaper and pidfd")
    async def test_reaps_child_in_its_own_session_after_leader_exit(self) -> None:
        enable_child_subreaper()
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-c",
            "import subprocess, sys, time; "
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], "
            "start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); "
            "print(child.pid, flush=True); time.sleep(60)",
            stdout=asyncio.subprocess.PIPE, start_new_session=True,
        )
        child_pid = int(await asyncio.wait_for(proc.stdout.readline(), 5))
        self.assertTrue(await stop_process(proc, reap_adopted=True))
        with self.assertRaises(ProcessLookupError):
            os.kill(child_pid, 0)

    async def test_route_manager_rejects_collisions_and_uses_exact_delete(self) -> None:
        iface = "ppp1234567890"
        cidr = "203.0.113.12/32"
        routes = SplitRouteManager(cidr)
        with patch.object(routes, "_run_ip", new_callable=AsyncMock) as ip:
            with self.assertRaises(ValueError):
                await routes.add_host_route(cidr, "eth0")
            with self.assertRaises(ValueError):
                await routes.add_host_route("203.0.113.13/32", iface)
            ip.assert_not_awaited()
            ip.return_value = (0, b"existing", b"")
            with self.assertRaises(RuntimeError):
                await routes.add_host_route(cidr, iface)
            ip.assert_awaited_once_with("show", "table", "all", "exact", cidr)
            ip.return_value = (0, b"", b"")
            await routes.add_host_route(cidr, iface)
            ip.assert_awaited_with("add", "table", "main", cidr, "dev", iface, "proto", "242")
            await routes.remove_host_route(cidr, iface)
            ip.assert_awaited_with("del", "table", "main", cidr, "dev", iface, "proto", "242")

    async def test_route_errors_cleanup_and_monitor_exception_reaps_process(self) -> None:
        for mode in ("collision", "delete", "long-line", "wrong-interface", "cancel-route"):
            with self.subTest(mode=mode):
                script = """
import sys, time
sys.stdin.readline()
iface = next(arg.split("=")[1] for arg in sys.argv if arg.startswith("--pppd-ifname="))
"""
                if mode == "wrong-interface":
                    script += "iface = 'ppp0'\n"
                if mode == "long-line":
                    script += "print('a' * 70000, flush=True)\n"
                script += """
print(f"INFO:   Interface {iface} is UP.", flush=True)
print("INFO:   Tunnel is up and running.", flush=True)
time.sleep(60)
"""
                binary = _make_fake_openfortivpn(self.tmpdir, script)
                routes = FakeRouteManager()
                if mode == "collision":
                    routes.add_host_route = AsyncMock(side_effect=RuntimeError("existing route"))
                elif mode == "delete":
                    routes.remove_host_route = AsyncMock(return_value=False)
                elif mode == "cancel-route":
                    adding = asyncio.Event()
                    finish_add = asyncio.Event()
                    add_route = routes.add_host_route

                    async def slow_add(cidr, iface):
                        adding.set()
                        await finish_add.wait()
                        await add_route(cidr, iface)

                    routes.add_host_route = slow_add
                cfg = HelperConfig(socket_path=self.socket_path, socket_group="", vpn_username="sample-user", moodle_cidr="203.0.113.12/32", openfortivpn_bin=binary)
                daemon = VpnHelperDaemon(cfg, credential_provider=AsyncMock(return_value="pw"),
                                         route_manager=routes)
                await daemon.start_server()
                reader, writer = await asyncio.open_unix_connection(self.socket_path)
                try:
                    await _write(writer, {"type": "start"})
                    session = daemon._session
                    self.assertEqual((await _read(reader))["type"], "started")
                    session = daemon._session or session
                    proc = session.process
                    if mode == "delete":
                        await self.wait_for_state("connected")
                        await _write(writer, {"type": "stop_owned"})
                    elif mode == "cancel-route":
                        await asyncio.wait_for(adding.wait(), 5)
                        await _write(writer, {"type": "stop_owned"})
                        await self.wait_for_state("disconnecting")
                        finish_add.set()
                    events = []
                    while line := await asyncio.wait_for(reader.readline(), 5):
                        events.append(json.loads(line))
                    self.assertIsNotNone(proc.returncode)
                    expected = {"delete": "STOP_FAILED", "cancel-route": "START_CANCELLED"}
                    self.assertEqual(events[-1]["code"], expected.get(mode, "START_FAILED"))
                    if mode == "delete":
                        status = await self.wait_for_state("error")
                        self.assertIn("Could not remove Moodle route", status["lastError"])
                        self.assertIn(status["lastError"], status["recentLogs"])
                    else:
                        self.assertEqual(routes.removed, routes.added)
                    if mode == "cancel-route":
                        self.assertEqual(len(routes.removed), 1)
                finally:
                    writer.close()
                    await writer.wait_closed()
                    await daemon.shutdown()

    async def test_status_unconfigured_start_and_idempotent_stop(self) -> None:
        routes = FakeRouteManager()
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            vpn_username="sample-user",
            moodle_cidr="203.0.113.12/32",
            socket_mode=0o600,
            openfortivpn_bin=sys.executable,
            oci_secret_ocid=None,
        )
        daemon = VpnHelperDaemon(cfg, route_manager=routes)
        await daemon.start_server()
        try:
            st = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertEqual(st["type"], "status")
            self.assertEqual(st["state"], "disconnected")
            self.assertFalse(st["running"])
            self.assertIn("stop_owned", st["capabilities"])
            self.assertFalse(st["circuitBreaker"]["open"])

            rejected = await _send_cmd(self.socket_path, {"type": "start", "trustedCert": "0" * 64})
            self.assertEqual(rejected["code"], "INVALID_REQUEST")
            reader, writer = await asyncio.open_unix_connection(self.socket_path)
            writer.write(b"x" * 65537 + b"\n")
            await writer.drain()
            self.assertEqual((await _read(reader))["code"], "PAYLOAD_TOO_LARGE")
            writer.close()
            await writer.wait_closed()
            with patch("hoppii_vpn_helper.daemon._is_admin", return_value=False):
                forbidden = await _send_cmd(self.socket_path, {"type": "stop"})
            self.assertEqual(forbidden["code"], "FORBIDDEN")

            # Start with unconfigured Vault -> credential-not-configured
            res = await _send_cmd(
                self.socket_path,
                {
                    "type": "start",
                    "host": "sslvpn.hosei.ac.jp",
                    "port": 443,
                    "username": "sample-user",
                    "mode": "split",
                    "owner": "university-fetch",
                },
            )
            self.assertEqual(res["type"], "error")
            self.assertEqual(res["code"], "CREDENTIAL_NOT_CONFIGURED")
            self.assertIn("credential-not-configured", res["message"])
            self.assertEqual(routes.added, [])

            # Reject full-tunnel mode
            full_res = await _send_cmd(
                self.socket_path,
                {
                    "type": "start",
                    "host": "sslvpn.hosei.ac.jp",
                    "port": 443,
                    "username": "sample-user",
                    "mode": "full",
                    "owner": "university-fetch",
                },
            )
            self.assertEqual(full_res["type"], "error")
            self.assertEqual(full_res["code"], "INVALID_REQUEST")

            # Idempotent stop when disconnected
            with patch("hoppii_vpn_helper.daemon._is_admin", return_value=True):
                stop1 = await _send_cmd(self.socket_path, {"type": "stop"})
            stop2 = await _send_cmd(self.socket_path, {"type": "stop_owned", "owner": "university-fetch"})
            self.assertEqual(stop1["type"], "stopped")
            self.assertFalse(stop1["wasRunning"])
            self.assertEqual(stop2["type"], "stopped")
            self.assertFalse(stop2["wasRunning"])
        finally:
            await daemon.shutdown()

    async def test_stdin_password_split_route_ownership_and_stop(self) -> None:
        capture_file = os.path.join(self.tmpdir, "captured.json")
        secret_pw = "SuperSecret-Test-Pw-987!"
        fake_bin = _make_fake_openfortivpn(
            self.tmpdir,
            f"""
import json, os, signal, sys, time
pw = sys.stdin.readline().rstrip("\\r\\n")
with open({capture_file!r}, "w", encoding="utf-8") as fh:
    json.dump({{"argv": sys.argv[1:], "env": dict(os.environ), "stdin_pw": pw}}, fh)
iface = next(arg.split("=")[1] for arg in sys.argv if arg.startswith("--pppd-ifname="))
print(f"INFO:   Interface {{iface}} is UP.", flush=True)
print("INFO:   Tunnel is up and running.", flush=True)
print("DEBUG:  leaked=" + pw, flush=True)
stop = False
def _h(s, f):
    global stop
    stop = True
signal.signal(signal.SIGTERM, _h)
for _ in range(100):
    if stop:
        break
    time.sleep(0.05)
print("INFO:   Logged out.", flush=True)
""",
        )
        routes = FakeRouteManager()
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            vpn_username="sample-user",
            moodle_cidr="203.0.113.12/32",
            socket_mode=0o600,
            openfortivpn_bin=fake_bin,
        )
        daemon = VpnHelperDaemon(
            cfg,
            credential_provider=AsyncMock(return_value=secret_pw),
            route_manager=routes,
        )
        await daemon.start_server()
        try:
            reader, writer = await asyncio.open_unix_connection(self.socket_path)
            writer.write(
                (
                    json.dumps(
                        {
                            "type": "start",
                            "host": "sslvpn.hosei.ac.jp",
                            "port": 443,
                            "username": "sample-user",
                            "mode": "split",
                            "owner": "university-fetch",
                        }
                    )
                    + "\n"
                ).encode("utf-8")
            )
            await writer.drain()

            events = []
            for _ in range(5):
                line = await asyncio.wait_for(reader.readline(), timeout=5.0)
                evt = json.loads(line.decode("utf-8"))
                events.append(evt)
                if evt.get("type") == "log" and "Tunnel is up and running" in evt.get("line", ""):
                    break

            self.assertEqual(events[0]["type"], "started")
            # Verify password was redacted from any log event
            leaked_line = await asyncio.wait_for(reader.readline(), timeout=5.0)
            leaked_evt = json.loads(leaked_line.decode("utf-8"))
            self.assertNotIn(secret_pw, leaked_evt.get("line", ""))
            self.assertIn("[REDACTED]", leaked_evt.get("line", ""))

            # Verify argv, env, stdin capture
            with open(capture_file, encoding="utf-8") as fh:
                cap = json.load(fh)
            self.assertIn("--no-routes", cap["argv"])
            self.assertIn("--no-dns", cap["argv"])
            self.assertIn("--pppd-no-peerdns", cap["argv"])
            self.assertIn("sample-user", cap["argv"])
            self.assertNotIn(secret_pw, " ".join(cap["argv"]))
            self.assertNotIn(secret_pw, json.dumps(cap["env"]))
            self.assertEqual(cap["stdin_pw"], secret_pw)

            # Verify split route added
            self.assertEqual(len(routes.added), 1)
            self.assertEqual(routes.added[0][0], "203.0.113.12/32")
            self.assertRegex(routes.added[0][1], r"^ppp[0-9a-f]{10}$")

            # Verify status reports connected & owner
            st = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertTrue(st["running"])
            self.assertEqual(st["state"], "connected")
            self.assertEqual(st["owner"], "university-fetch")

            # Second start -> SESSION_ACTIVE
            dup = await _send_cmd(
                self.socket_path,
                {"type": "start", "owner": "other-client"},
            )
            self.assertEqual(dup["type"], "error")
            self.assertEqual(dup["code"], "SESSION_ACTIVE")

            # Wrong owner stop_owned -> NOT_OWNER, session remains running
            wrong_stop = await _send_cmd(
                self.socket_path,
                {"type": "stop_owned", "owner": "university-fetch"},
            )
            self.assertEqual(wrong_stop["type"], "error")
            self.assertEqual(wrong_stop["code"], "NOT_OWNER")
            st_still = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertTrue(st_still["running"])

            # Only the starting socket can stop. An attached lease suppresses this too.
            attach_reader, attach_writer = await asyncio.open_unix_connection(self.socket_path)
            await _write(attach_writer, {"type": "attach"})
            attached = await _read(attach_reader)
            self.assertEqual(attached["type"], "attached")
            status = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertIn(attached["client"], status["clients"])
            await _write(writer, {"type": "stop_owned"})
            self.assertEqual((await _read(reader))["code"], "SESSION_IN_USE")
            attach_writer.close()
            await attach_writer.wait_closed()
            await self.wait_for_state("connected", clients=["university-fetch"])

            writer.write((json.dumps({"type": "stop_owned", "owner": "university-fetch"}) + "\n").encode("utf-8"))
            await writer.drain()
            tail_events = []
            while True:
                line = await asyncio.wait_for(reader.readline(), timeout=5.0)
                if not line:
                    break
                tail_events.append(json.loads(line.decode("utf-8")))
            writer.close()

            self.assertEqual([e["type"] for e in tail_events], ["stopped", "exit"])
            self.assertEqual(routes.removed, routes.added)
            st_after = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertFalse(st_after["running"])
            self.assertEqual(st_after["state"], "disconnected")
        finally:
            await daemon.shutdown()

    async def test_release_token_enables_cross_process_stop_owned(self) -> None:
        fake_bin = _make_fake_openfortivpn(
            self.tmpdir,
            """
import signal, sys, time
_ = sys.stdin.readline()
iface = next(arg.split("=")[1] for arg in sys.argv if arg.startswith("--pppd-ifname="))
print(f"INFO:   Interface {iface} is UP.", flush=True)
print("INFO:   Tunnel is up and running.", flush=True)
stop = False
def _h(s, f):
    global stop
    stop = True
signal.signal(signal.SIGTERM, _h)
for _ in range(200):
    if stop:
        break
    time.sleep(0.05)
""",
        )
        routes = FakeRouteManager()
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            vpn_username="sample-user",
            moodle_cidr="203.0.113.12/32",
            socket_mode=0o600,
            openfortivpn_bin=fake_bin,
        )
        daemon = VpnHelperDaemon(
            cfg,
            credential_provider=AsyncMock(return_value="test-pw"),
            route_manager=routes,
        )
        await daemon.start_server()
        reader, writer = await asyncio.open_unix_connection(self.socket_path)
        try:
            await _write(writer, {"type": "start", "owner": "university-fetch"})
            started = await _read(reader)
            self.assertEqual(started["type"], "started")
            token = started.get("release_token")
            self.assertIsInstance(token, str)
            self.assertGreaterEqual(len(token), 32)
            await self.wait_for_state("connected", running=True)

            status = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertNotIn("release_token", status)
            self.assertNotIn(token, json.dumps(status))

            # Simulate the originating CLI process exiting while the tunnel stays up.
            writer.close()
            await writer.wait_closed()
            await asyncio.sleep(0.1)
            still_running = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertTrue(still_running["running"])

            # A new connection without a valid release token cannot stop the session.
            missing = await _send_cmd(
                self.socket_path,
                {"type": "stop_owned", "owner": "university-fetch"},
            )
            self.assertEqual(missing["type"], "error")
            self.assertEqual(missing["code"], "NOT_OWNER")
            wrong = await _send_cmd(
                self.socket_path,
                {
                    "type": "stop_owned",
                    "owner": "university-fetch",
                    "release_token": "wrong-release-token",
                },
            )
            self.assertEqual(wrong["type"], "error")
            self.assertEqual(wrong["code"], "NOT_OWNER")
            self.assertNotIn(token, json.dumps(wrong))
            wrong_owner = await _send_cmd(
                self.socket_path,
                {
                    "type": "stop_owned",
                    "owner": "different-owner",
                    "release_token": token,
                },
            )
            self.assertEqual(wrong_owner["type"], "error")
            self.assertEqual(wrong_owner["code"], "NOT_OWNER")
            self.assertTrue((await _send_cmd(self.socket_path, {"type": "status"}))["running"])

            # A fresh socket with owner + matching release token stops cleanly.
            stopped = await _send_cmd(
                self.socket_path,
                {
                    "type": "stop_owned",
                    "owner": "university-fetch",
                    "release_token": token,
                },
            )
            self.assertEqual(stopped["type"], "stopped")
            self.assertTrue(stopped["ok"])
            self.assertTrue(stopped["wasRunning"])
            after = await self.wait_for_state("disconnected")
            self.assertFalse(after["running"])
            self.assertEqual(routes.removed, routes.added)
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass
            await daemon.shutdown()

    async def test_circuit_breaker_and_max_session_timeout(self) -> None:
        # 1. Auth-fail fake openfortivpn trips circuit breaker after 3 failures
        fake_fail_bin = _make_fake_openfortivpn(
            self.tmpdir,
            """
import sys
_ = sys.stdin.readline()
print("ERROR:  Could not authenticate to gateway (HTTP 401).", flush=True)
sys.exit(1)
""",
        )
        routes = FakeRouteManager()
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            vpn_username="sample-user",
            moodle_cidr="203.0.113.12/32",
            socket_mode=0o600,
            openfortivpn_bin=fake_fail_bin,
            cb_failure_threshold=3,
            cb_cooldown_seconds=300,
            cb_state_path=os.path.join(self.tmpdir, "breaker.json"),
        )
        daemon = VpnHelperDaemon(
            cfg,
            credential_provider=AsyncMock(return_value="dummy-pw"),
            route_manager=routes,
        )
        await daemon.start_server()
        try:
            for _ in range(3):
                reader, writer = await asyncio.open_unix_connection(self.socket_path)
                writer.write((json.dumps({"type": "start", "owner": "university-fetch"}) + "\n").encode("utf-8"))
                await writer.drain()
                while await asyncio.wait_for(reader.readline(), timeout=5.0):
                    pass
                writer.close()

            st = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertTrue(st["circuitBreaker"]["open"])
            self.assertEqual(st["circuitBreaker"]["consecutiveFailures"], 3)

            # 4th attempt is immediately rejected with CIRCUIT_OPEN
            blocked = await _send_cmd(self.socket_path, {"type": "start", "owner": "university-fetch"})
            self.assertEqual(blocked["type"], "error")
            self.assertEqual(blocked["code"], "CIRCUIT_OPEN")
        finally:
            await daemon.shutdown()

        replacement = VpnHelperDaemon(cfg, route_manager=routes)
        await replacement.start_server()
        try:
            st = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertEqual(st["circuitBreaker"]["openUntil"], blocked["circuitBreaker"]["openUntil"])
            self.assertEqual(st["circuitBreaker"]["consecutiveFailures"], 3)
        finally:
            await replacement.shutdown()

        # 2. Max-session auto-disconnect safety valve
        fake_long_bin = _make_fake_openfortivpn(
            self.tmpdir,
            """
import signal, sys, time
_ = sys.stdin.readline()
iface = next(arg.split("=")[1] for arg in sys.argv if arg.startswith("--pppd-ifname="))
print(f"INFO:   Interface {iface} is UP.", flush=True)
print("INFO:   Tunnel is up and running.", flush=True)
stop = False
def _h(s, f):
    global stop
    stop = True
signal.signal(signal.SIGTERM, _h)
for _ in range(200):
    if stop:
        break
    time.sleep(0.05)
""",
        )
        routes2 = FakeRouteManager()
        cfg2 = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            vpn_username="sample-user",
            moodle_cidr="203.0.113.12/32",
            socket_mode=0o600,
            openfortivpn_bin=fake_long_bin,
            max_session_seconds=1,
        )
        daemon2 = VpnHelperDaemon(
            cfg2,
            credential_provider=AsyncMock(return_value="dummy-pw"),
            route_manager=routes2,
        )
        await daemon2.start_server()
        try:
            reader, writer = await asyncio.open_unix_connection(self.socket_path)
            writer.write((json.dumps({"type": "start", "owner": "university-fetch"}) + "\n").encode("utf-8"))
            await writer.drain()
            events = []
            while True:
                line = await asyncio.wait_for(reader.readline(), timeout=5.0)
                if not line:
                    break
                events.append(json.loads(line.decode("utf-8")))
            writer.close()

            self.assertTrue(any("Max session duration" in e.get("line", "") for e in events if e.get("type") == "log"))
            self.assertEqual(len(routes2.added), 1)
            self.assertEqual(routes2.removed, routes2.added)
            st2 = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertFalse(st2["running"])
            self.assertEqual(st2["lastDisconnectReason"], "idleTimeout")
        finally:
            await daemon2.shutdown()

    async def test_socket_group_chown_uses_resolved_gid_and_mode(self) -> None:
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="sample-group",
            socket_mode=0o660,
            vpn_username="sample-user",
        )
        daemon = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        with patch("hoppii_vpn_helper.daemon.grp.getgrnam", return_value=SimpleNamespace(gr_gid=4321)) as lookup, \
                patch("hoppii_vpn_helper.daemon.os.chown") as chown:
            await daemon.start_server()
            try:
                lookup.assert_called_once_with("sample-group")
                chown.assert_called_once()
                chown_args, chown_kwargs = chown.call_args
                self.assertEqual(chown_args[0], "helper.sock")
                self.assertEqual(chown_args[1:], (-1, 4321))
                self.assertIsInstance(chown_kwargs.get("dir_fd"), int)
                self.assertEqual(stat.S_IMODE(os.stat(self.socket_path).st_mode), 0o660)
            finally:
                await daemon.shutdown()

    async def test_socket_group_missing_fails_fast_naming_env(self) -> None:
        cfg = HelperConfig(socket_path=self.socket_path, socket_group="missing-group-uf-test")
        daemon = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        with self.assertRaisesRegex(ValueError, "VPN_HELPER_SOCKET_GROUP"):
            await daemon.start_server()
        self.assertFalse(os.path.exists(self.socket_path))

    async def test_socket_group_empty_skips_chown(self) -> None:
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            socket_mode=0o600,
            vpn_username="sample-user",
        )
        daemon = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        with patch("hoppii_vpn_helper.daemon.os.chown", side_effect=AssertionError("chown must not run")):
            await daemon.start_server()
        try:
            self.assertEqual(stat.S_IMODE(os.stat(self.socket_path).st_mode), 0o600)
        finally:
            await daemon.shutdown()

    async def test_start_server_requires_existing_parent_directory(self) -> None:
        missing_parent = os.path.join(self.tmpdir, "missing-parent")
        socket_path = os.path.join(missing_parent, "helper.sock")
        daemon = VpnHelperDaemon(
            HelperConfig(socket_path=socket_path, vpn_username="sample-user"),
            route_manager=FakeRouteManager(),
        )
        with self.assertRaisesRegex(RuntimeError, "parent directory is unavailable"):
            await daemon.start_server()
        self.assertFalse(os.path.exists(missing_parent))
        self.assertFalse(os.path.exists(socket_path))

    async def test_install_plan_and_daemon_reject_incompatible_socket_lock_entry(self) -> None:
        base = {
            "VPN_HELPER_USERNAME": "sample-user",
            "OCI_VPN_SECRET_OCID": "ocid1.vaultsecret.oc1.example.test",
            "VPN_HELPER_SOCKET_GROUP": "sample-group",
        }
        for kind in ("directory", "symlink"):
            with self.subTest(kind=kind):
                socket_path = os.path.join(self.tmpdir, f"lock-{kind}.sock")
                lock_path = f"{socket_path}.lock"
                if kind == "directory":
                    os.mkdir(lock_path)
                else:
                    target = os.path.join(self.tmpdir, f"lock-{kind}-target.txt")
                    Path(target).write_text("lock-target", encoding="utf-8")
                    os.symlink(target, lock_path)

                plan = build_install_plan(
                    {**base, "VPN_HELPER_SOCKET_PATH": socket_path},
                    _resolve_sample_group,
                    allowed_socket_roots=(self.tmpdir,),
                )
                self.assertFalse(plan["configured"])
                self.assertFalse(plan["start_service"])
                self.assertTrue(any("lock" in error for error in plan["errors"]), plan["errors"])

                daemon = VpnHelperDaemon(
                    HelperConfig(
                        socket_path=socket_path,
                        socket_group="",
                        socket_mode=0o600,
                        vpn_username="sample-user",
                    ),
                    route_manager=FakeRouteManager(),
                )
                with self.assertRaisesRegex(RuntimeError, "lock"):
                    await daemon.start_server()
                self.assertFalse(os.path.exists(socket_path))
                if kind == "directory":
                    self.assertTrue(os.path.isdir(lock_path))
                else:
                    self.assertTrue(os.path.islink(lock_path))

        group_writable_lock = os.path.join(self.tmpdir, "lock-mode.sock.lock")
        Path(group_writable_lock).write_text("", encoding="utf-8")
        os.chmod(group_writable_lock, 0o660)
        plan = build_install_plan(
            {
                **base,
                "VPN_HELPER_SOCKET_PATH": os.path.join(self.tmpdir, "lock-mode.sock"),
            },
            _resolve_sample_group,
            allowed_socket_roots=(self.tmpdir,),
        )
        self.assertFalse(plan["start_service"])
        self.assertTrue(any("lock" in error for error in plan["errors"]), plan["errors"])

    async def test_start_server_refuses_regular_file_and_preserves_it(self) -> None:
        with open(self.socket_path, "w", encoding="utf-8") as fh:
            fh.write("do-not-delete")
        daemon = VpnHelperDaemon(
            HelperConfig(socket_path=self.socket_path, vpn_username="sample-user"),
            route_manager=FakeRouteManager(),
        )
        with self.assertRaisesRegex(RuntimeError, "non-socket"):
            await daemon.start_server()
        self.assertTrue(os.path.isfile(self.socket_path))
        self.assertEqual(Path(self.socket_path).read_text(encoding="utf-8"), "do-not-delete")

    async def test_start_server_refuses_symlink_and_preserves_it(self) -> None:
        target = os.path.join(self.tmpdir, "target.txt")
        Path(target).write_text("target-data", encoding="utf-8")
        os.symlink(target, self.socket_path)
        daemon = VpnHelperDaemon(
            HelperConfig(socket_path=self.socket_path, vpn_username="sample-user"),
            route_manager=FakeRouteManager(),
        )
        with self.assertRaisesRegex(RuntimeError, "non-socket"):
            await daemon.start_server()
        self.assertTrue(os.path.islink(self.socket_path))
        self.assertEqual(Path(target).read_text(encoding="utf-8"), "target-data")

    async def test_start_server_refuses_active_socket_listener(self) -> None:
        cfg = HelperConfig(socket_path=self.socket_path, socket_mode=0o600, vpn_username="sample-user")
        first = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        await first.start_server()
        second = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        try:
            with self.assertRaisesRegex(RuntimeError, "active listener"):
                await second.start_server()
            self.assertTrue(os.path.exists(self.socket_path))
            status = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertEqual(status["type"], "status")
        finally:
            await first.shutdown()

    async def test_start_server_replaces_stale_socket_only(self) -> None:
        stale = __import__("socket").socket(__import__("socket").AF_UNIX, __import__("socket").SOCK_STREAM)
        try:
            stale.bind(self.socket_path)
        finally:
            stale.close()
        self.assertTrue(stat.S_ISSOCK(os.lstat(self.socket_path).st_mode))
        daemon = VpnHelperDaemon(
            HelperConfig(socket_path=self.socket_path, socket_mode=0o600, vpn_username="sample-user"),
            route_manager=FakeRouteManager(),
        )
        await daemon.start_server()
        try:
            status = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertEqual(status["type"], "status")
        finally:
            await daemon.shutdown()
        self.assertFalse(os.path.exists(self.socket_path))

    async def test_shutdown_does_not_delete_replaced_socket_entry(self) -> None:
        daemon = VpnHelperDaemon(
            HelperConfig(socket_path=self.socket_path, socket_mode=0o600, vpn_username="sample-user"),
            route_manager=FakeRouteManager(),
        )
        await daemon.start_server()
        os.unlink(self.socket_path)
        Path(self.socket_path).write_text("replacement", encoding="utf-8")
        await daemon.shutdown()
        self.assertTrue(os.path.isfile(self.socket_path))
        self.assertEqual(Path(self.socket_path).read_text(encoding="utf-8"), "replacement")

    async def test_shutdown_does_not_delete_symlink_to_renamed_socket(self) -> None:
        daemon = VpnHelperDaemon(
            HelperConfig(socket_path=self.socket_path, socket_mode=0o600, vpn_username="sample-user"),
            route_manager=FakeRouteManager(),
        )
        await daemon.start_server()
        renamed = os.path.join(self.tmpdir, "helper-renamed.sock")
        os.rename(self.socket_path, renamed)
        os.symlink(renamed, self.socket_path)
        await daemon.shutdown()
        self.assertTrue(os.path.islink(self.socket_path))
        self.assertTrue(stat.S_ISSOCK(os.lstat(renamed).st_mode))

    async def test_shutdown_serializes_socket_cleanup_with_startup(self) -> None:
        real_unlink = os.unlink
        paused = threading.Event()
        second_about_to_start = threading.Event()
        second_started = threading.Event()
        second_stop = threading.Event()
        second_result: dict[str, object] = {}
        basename = os.path.basename(self.socket_path)

        def slow_unlink(path, *args, **kwargs):
            if (
                path == basename
                and kwargs.get("dir_fd") is not None
                and not paused.is_set()
            ):
                paused.set()
                if not second_about_to_start.wait(5):
                    raise AssertionError("helper 2 did not launch while helper 1 was paused")
                # Give helper 2 time to contend for the shared socket lock while
                # helper 1 is still inside its locked lstat/unlink cleanup.
                time.sleep(0.2)
            return real_unlink(path, *args, **kwargs)

        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            socket_mode=0o600,
            vpn_username="sample-user",
        )
        first = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        await first.start_server()
        old_info = os.lstat(self.socket_path)

        def run_second() -> None:
            async def scenario() -> None:
                second = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
                await second.start_server()
                second_started.set()
                status = await _send_cmd(self.socket_path, {"type": "status"})
                second_result["status"] = status
                await asyncio.to_thread(second_stop.wait, 5)
                await second.shutdown()

            try:
                asyncio.run(scenario())
            except BaseException as exc:  # noqa: BLE001 - surfaced through second_result
                second_result["error"] = exc

        second_thread = threading.Thread(target=run_second, daemon=True)

        def launch_second() -> None:
            if paused.wait(5):
                second_about_to_start.set()
                second_thread.start()

        launcher = threading.Thread(target=launch_second, daemon=True)
        launcher.start()
        try:
            with patch(
                "hoppii_vpn_helper.daemon.os.unlink", side_effect=slow_unlink
            ):
                await asyncio.wait_for(first.shutdown(), 10)
            launcher.join(timeout=5)
            self.assertTrue(paused.is_set())
            await asyncio.to_thread(second_started.wait, 5)
            self.assertTrue(second_started.is_set(), second_result.get("error"))
            self.assertTrue(stat.S_ISSOCK(os.lstat(self.socket_path).st_mode))
            self.assertTrue(os.path.exists(f"{self.socket_path}.lock"))
            status = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertEqual(status["type"], "status")
            self.assertNotIn("error", second_result)
            self.assertEqual(second_result["status"]["type"], "status")
            new_info = os.lstat(self.socket_path)
            self.assertEqual(new_info.st_uid, old_info.st_uid)
        finally:
            second_stop.set()
            launcher.join(timeout=5)
            if second_thread.is_alive():
                second_thread.join(timeout=10)
            if os.path.exists(self.socket_path) and not second_started.is_set():
                with contextlib.suppress(OSError):
                    os.unlink(self.socket_path)

    async def test_shutdown_holds_lock_before_closing_listener_and_refuses_takeover(self) -> None:
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            socket_mode=0o600,
            vpn_username="sample-user",
        )
        first = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        await first.start_server()
        basename = os.path.basename(self.socket_path)
        real_acquire = first._acquire_socket_lock
        real_unlink = os.unlink
        server = first._server
        self.assertIsNotNone(server)
        real_server_close = server.close
        events: list[str] = []
        replacement_result: dict[str, object] = {}
        replacement_done = threading.Event()

        def record_unlink(path, *args, **kwargs):
            if path == basename and kwargs.get("dir_fd") is not None:
                self.assertTrue(
                    first._server is not None and first._server.is_serving(),
                    "listener must remain open while the owned socket is unlinked",
                )
                events.append("unlink")
            return real_unlink(path, *args, **kwargs)

        def record_close() -> None:
            events.append("listener_close")
            real_server_close()

        def run_replacement() -> None:
            async def attempt() -> None:
                replacement = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
                try:
                    await replacement.start_server()
                except BaseException as exc:  # noqa: BLE001 - asserted below
                    replacement_result["error"] = exc
                else:
                    replacement_result["started"] = True
                    await replacement.shutdown()

            try:
                asyncio.run(attempt())
            except BaseException as exc:  # noqa: BLE001 - surfaced below
                replacement_result["thread_error"] = exc
            finally:
                replacement_done.set()

        def intercept_acquire(dir_fd: int, basename_arg: str) -> int:
            events.append("lock_before")
            self.assertTrue(
                first._server is not None and first._server.is_serving(),
                "shutdown must acquire the sibling lock before closing the listener",
            )
            replacement_thread = threading.Thread(target=run_replacement, daemon=True)
            replacement_thread.start()
            self.assertTrue(
                replacement_done.wait(5), "replacement daemon attempt did not finish"
            )
            replacement_thread.join(timeout=5)
            lock_fd = real_acquire(dir_fd, basename_arg)
            events.append("lock_acquired")
            return lock_fd

        first._acquire_socket_lock = intercept_acquire
        with patch("hoppii_vpn_helper.daemon.os.unlink", side_effect=record_unlink), \
                patch.object(server, "close", side_effect=record_close):
            await asyncio.wait_for(first.shutdown(), 10)

        self.assertNotIn("started", replacement_result)
        self.assertNotIn("thread_error", replacement_result)
        error = replacement_result.get("error")
        self.assertIsInstance(error, RuntimeError)
        self.assertRegex(str(error), "active listener")
        self.assertEqual(
            events,
            ["lock_before", "lock_acquired", "unlink", "listener_close"],
        )
        self.assertFalse(os.path.exists(self.socket_path))

    async def test_shutdown_refuses_to_unlink_active_replacement_with_reused_identity(self) -> None:
        cfg = HelperConfig(
            socket_path=self.socket_path,
            socket_group="",
            socket_mode=0o600,
            vpn_username="sample-user",
        )
        first = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        await first.start_server()
        replacement = VpnHelperDaemon(cfg, route_manager=FakeRouteManager())
        try:
            os.unlink(self.socket_path)
            await replacement.start_server()
            replacement_info = os.lstat(self.socket_path)
            first_server = first._server
            self.assertIsNotNone(first_server)
            first_server.close()
            await asyncio.wait_for(first_server.wait_closed(), 1)
            first._server = None
            # Simulate ext4 reusing the freed listening socket inode for the
            # replacement daemon's active listener.
            first._socket_identity = (
                replacement_info.st_dev,
                replacement_info.st_ino,
            )
            await asyncio.wait_for(first.shutdown(), 5)
            self.assertTrue(stat.S_ISSOCK(os.lstat(self.socket_path).st_mode))
            status = await _send_cmd(self.socket_path, {"type": "status"})
            self.assertEqual(status["type"], "status")
        finally:
            await replacement.shutdown()
        self.assertFalse(os.path.exists(self.socket_path))

    async def test_start_server_rejects_world_writable_parent_directory(self) -> None:
        os.chmod(self.tmpdir, 0o777)
        try:
            daemon = VpnHelperDaemon(
                HelperConfig(socket_path=self.socket_path, socket_mode=0o600, vpn_username="sample-user"),
                route_manager=FakeRouteManager(),
            )
            with self.assertRaisesRegex(RuntimeError, "untrusted directory"):
                await daemon.start_server()
            self.assertFalse(os.path.exists(self.socket_path))
        finally:
            os.chmod(self.tmpdir, 0o700)

    async def test_stale_cleanup_does_not_delete_replacement_regular_file(self) -> None:
        stale = __import__("socket").socket(__import__("socket").AF_UNIX, __import__("socket").SOCK_STREAM)
        try:
            stale.bind(self.socket_path)
        finally:
            stale.close()

        def replace_during_probe(path: str) -> bool:
            os.unlink(path)
            Path(path).write_text("replacement-data", encoding="utf-8")
            return True

        daemon = VpnHelperDaemon(
            HelperConfig(socket_path=self.socket_path, socket_mode=0o600, vpn_username="sample-user"),
            route_manager=FakeRouteManager(),
        )
        with patch(
            "hoppii_vpn_helper.daemon._probe_socket_is_stale",
            side_effect=replace_during_probe,
        ):
            with self.assertRaisesRegex(RuntimeError, "changed entry|non-socket"):
                await daemon.start_server()
        self.assertTrue(os.path.isfile(self.socket_path))
        self.assertEqual(Path(self.socket_path).read_text(encoding="utf-8"), "replacement-data")


if __name__ == "__main__":
    unittest.main()
