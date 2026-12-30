"""Asyncio Unix-socket NDJSON daemon for the Linux Hoppi VPN helper."""

from __future__ import annotations

import asyncio
import contextlib
import errno
import fcntl
import grp
import hmac
import inspect
import json
import logging
import os
import re
import secrets
import signal
import socket
import ssl
import stat
import struct
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

from . import __version__
from .circuit_breaker import AuthCircuitBreaker
from .config import (
    HelperConfig,
    open_trusted_socket_parent,
    probe_active_socket_listener,
    validate_cb_state_target,
    validate_socket_cb_state_collision,
    validate_socket_parent_dir,
    validate_socket_path,
)
from .credentials import CredentialError, get_vault_password, validate_password
from .process import ProcessCleanupError, enable_child_subreaper, stop_process
from .routing import RouteAddUncertain, SplitRouteManager

logger = logging.getLogger("hoppii_vpn_helper")

PPP_IFACE_RE = re.compile(r"Interface\s+(\S+)\s+is\s+UP", re.IGNORECASE)
TUNNEL_UP_RE = re.compile(r"Tunnel is up and running", re.IGNORECASE)
AUTH_FAIL_RE = re.compile(
    r"Could not authenticate|Login failed|Invalid username|HTTP\s+401|HTTP\s+403",
    re.IGNORECASE,
)
GATEWAY_HANGUP_RE = re.compile(
    r"modem hang(?:ing )?up|modem hanging up|\bSIGHUP\b|LCP\s+(?:close|terminated by peer)|\bLogg(?:ed|ing) out",
    re.IGNORECASE,
)
PASSWORD_ASSIGN_RE = re.compile(r"(password\s*=\s*)(.*)", re.IGNORECASE)

CAPABILITIES = ["stop_owned", "attach", "circuit_breaker", "vault_credentials"]
PAYLOAD_LIMIT = 65536
SEND_TIMEOUT = 0.5


async def probe_moodle_tls(host: str, port: int) -> bool:
    try:
        async with asyncio.timeout(2.5):
            ctx = ssl.create_default_context()
            _, writer = await asyncio.open_connection(host, port, ssl=ctx, server_hostname=host)
            writer.close()
            await writer.wait_closed()
        return True
    except Exception:
        return False


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def sanitize_log_line(line: str, passwords: list[str]) -> str:
    for password in passwords:
        if password:
            line = line.replace(password, "[REDACTED]")
    clean = re.sub(r"[\r\n]+", " ", line).strip()
    return PASSWORD_ASSIGN_RE.sub(r"\1[REDACTED]", clean)[:2048]


def _error(code: str, message: str) -> dict:
    return {"type": "error", "code": code, "message": message}


def _probe_socket_is_stale(sock_path: str) -> bool:
    """Return True only for a stale socket; raise for active/uncertain paths."""
    active, _peer_pid = probe_active_socket_listener(sock_path)
    if active:
        raise RuntimeError(f"Socket {sock_path} is already in use by an active listener.")
    return True


def _is_admin(writer: asyncio.StreamWriter) -> bool:
    if not hasattr(socket, "SO_PEERCRED"):
        return False
    try:
        peer = writer.get_extra_info("socket")
        _, uid, _ = struct.unpack("iII", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        return uid == 0
    except (OSError, AttributeError, struct.error):
        return False


@dataclass
class ActiveSession:
    owner: str
    reader: asyncio.StreamReader
    writer: asyncio.StreamWriter
    iface: str = field(default_factory=lambda: "ppp" + secrets.token_hex(5))
    started_at: str = field(default_factory=utc_now_iso)
    started_at_mono: float = field(default_factory=time.monotonic)
    state: str = "connecting"
    process: asyncio.subprocess.Process | None = None
    credentials_task: asyncio.Task[str] | None = None
    task: asyncio.Task[None] | None = None
    route_task: asyncio.Task[None] | None = None
    up_at_mono: float | None = None
    auth_failed: bool = False
    hangup_seen: bool = False
    last_error_line: str | None = None
    stop_reason: str | None = None
    stop_on_start_socket: bool = False
    interruptible: bool = False
    terminal: dict = field(default_factory=lambda: {"type": "exit", "code": 1})
    leases: dict[asyncio.StreamWriter, str] = field(default_factory=dict)
    release_token: str = field(default_factory=lambda: secrets.token_urlsafe(32))


class VpnHelperDaemon:
    """Single-session helper. The event loop owns reservations and state transitions."""

    def __init__(
        self,
        config: HelperConfig | None = None,
        *,
        credential_provider: Callable[[HelperConfig], Awaitable[str]] | None = None,
        route_manager: SplitRouteManager | None = None,
        circuit_breaker: AuthCircuitBreaker | None = None,
    ) -> None:
        self.config = config or HelperConfig.from_env()
        self._credential_provider = credential_provider or get_vault_password
        self.route_manager = route_manager or SplitRouteManager(
            self.config.moodle_cidr, ip_bin=self.config.ip_bin
        )
        if self.config.trusted_cert and not re.fullmatch(r"[0-9a-fA-F]{64}", self.config.trusted_cert):
            raise ValueError("VPN_HELPER_TRUSTED_CERT must be a SHA-256 hex digest.")
        if self.config.cb_state_path is not None:
            validate_socket_cb_state_collision(
                self.config.socket_path, self.config.cb_state_path
            )
            validate_cb_state_target(self.config.cb_state_path)
        self.circuit_breaker = circuit_breaker or AuthCircuitBreaker(
            threshold=self.config.cb_failure_threshold,
            cooldown_seconds=self.config.cb_cooldown_seconds,
            state_path=self.config.cb_state_path,
        )
        self._session: ActiveSession | None = None
        self._daemon_state = "disconnected"
        self._recent_logs: deque[str] = deque(maxlen=25)
        self._last_error: str | None = None
        self._cleanup_error: str | None = None
        self._last_disconnect_reason: str | None = None
        self._last_session_ended_at: str | None = None
        self._last_session_duration_sec: int | None = None
        self._last_moodle_reachable: bool | None = None
        self._last_moodle_checked_at: str | None = None
        self._server: asyncio.AbstractServer | None = None
        self._socket_identity: tuple[int, int] | None = None
        self._socket_dir_fd: int | None = None
        self._socket_basename: str | None = None
        self._clients: dict[asyncio.StreamWriter, asyncio.Task] = {}
        self._stopping = False
        self._subreaper = False

    async def _send_json(self, writer: asyncio.StreamWriter, payload: dict[str, Any]) -> bool:
        if writer.is_closing():
            return False
        try:
            writer.write((json.dumps(payload) + "\n").encode())
            await asyncio.wait_for(writer.drain(), SEND_TIMEOUT)
            return True
        except (TimeoutError, OSError):
            writer.close()
            return False

    async def _log(self, session: ActiveSession, line: str) -> None:
        if line:
            self._recent_logs.append(line)
            await self._send_json(session.writer, {"type": "log", "line": line})

    def build_status_payload(self) -> dict[str, Any]:
        session = self._session
        return {
            "type": "status",
            "version": __version__,
            "capabilities": list(CAPABILITIES),
            "state": "stopping" if self._stopping else (session.state if session else self._daemon_state),
            "running": session is not None,
            "cleanupFailed": self._cleanup_error is not None,
            "host": self.config.vpn_host,
            "port": self.config.vpn_port,
            "pid": session.process.pid if session and session.process else None,
            "owner": session.owner if session else None,
            "clients": [session.owner, *session.leases.values()] if session else [],
            "startedAt": session.started_at if session else None,
            "moodleReachable": self._last_moodle_reachable,
            "moodleCheckedAt": self._last_moodle_checked_at,
            "lastError": self._last_error,
            "lastDisconnectReason": self._last_disconnect_reason,
            "lastSessionEndedAt": self._last_session_ended_at,
            "lastSessionDurationSec": self._last_session_duration_sec,
            "recentLogs": list(self._recent_logs),
            "circuitBreaker": self.circuit_breaker.to_status_dict(),
        }

    def _validate_start_request(self, msg: dict[str, Any]) -> str:
        if msg.get("host") not in (None, "", self.config.vpn_host):
            raise ValueError("Unsupported VPN gateway host.")
        port = msg.get("port")
        if port not in (None, "", self.config.vpn_port, str(self.config.vpn_port)):
            raise ValueError("Unsupported VPN gateway port.")
        if msg.get("username") not in (None, "", self.config.vpn_username):
            raise ValueError("Unsupported VPN username.")
        if msg.get("mode") not in (None, "", "split"):
            raise ValueError("Only split tunnel mode is supported.")
        if msg.get("trustedCert") not in (None, ""):
            raise ValueError("The VPN gateway certificate pin is configured by the administrator.")
        owner = msg.get("owner") or "client"
        if not isinstance(owner, str) or not owner.strip() or len(owner) > 64:
            raise ValueError("owner must be a non-empty string (<= 64 chars).")
        return owner.strip()

    def _reserve_start(self, msg: dict, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> dict | None:
        if self._stopping:
            return _error("START_CANCELLED", "The service is shutting down.")
        if self._session is not None:
            return {**_error("SESSION_ACTIVE", "Another VPN session is active."), "owner": self._session.owner}
        if self._cleanup_error:
            return _error("START_FAILED", self._cleanup_error)
        try:
            owner = self._validate_start_request(msg)
        except ValueError as exc:
            return _error("INVALID_REQUEST", str(exc))
        if self.circuit_breaker.is_open():
            return {
                **_error("CIRCUIT_OPEN", "VPN authentication is on cooldown."),
                "circuitBreaker": self.circuit_breaker.to_status_dict(),
            }

        session = ActiveSession(owner, reader, writer)
        self._session = session
        self._last_error = None
        self._last_disconnect_reason = None
        self._last_moodle_reachable = None
        self._last_moodle_checked_at = None
        session.task = asyncio.create_task(self._run_session(session), name="vpn-session")
        return None

    def _request_stop(self, session: ActiveSession, reason: str) -> None:
        if session.stop_reason is not None:
            return
        session.stop_reason = reason
        session.state = "disconnecting"
        if session.interruptible and not session.task.cancelling():
            session.task.cancel()

    def _check_start(self, session: ActiveSession) -> None:
        if session.stop_reason or session.reader.at_eof() or session.writer.is_closing():
            session.stop_reason = session.stop_reason or "client_closed"
            raise asyncio.CancelledError

    async def _connect(self, session: ActiveSession) -> str:
        self._check_start(session)
        if not self.config.vpn_username:
            raise RuntimeError("VPN username is not configured (set VPN_HELPER_USERNAME).")
        session.credentials_task = asyncio.create_task(self._credential_provider(self.config))
        password = validate_password(await asyncio.shield(session.credentials_task))
        self._check_start(session)
        cfg = self.config
        cmd = [
            cfg.openfortivpn_bin, "-c", "/dev/null", f"{cfg.vpn_host}:{cfg.vpn_port}",
            "-u", cfg.vpn_username, "--no-routes", "--no-dns", "--pppd-no-peerdns",
            f"--pppd-ifname={session.iface}",
        ]
        if cfg.trusted_cert:
            cmd.append(f"--trusted-cert={cfg.trusted_cert.lower()}")
        session.process = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"},
            start_new_session=True,
        )
        self._check_start(session)
        stdin = session.process.stdin
        stdin.write((password + "\n").encode())
        await stdin.drain()
        stdin.close()
        if not await self._send_json(
            session.writer,
            {"type": "started", "release_token": session.release_token},
        ):
            self._check_start(session)
        return password

    async def _handle_process_line(self, session: ActiveSession, raw_line: bytes, password: str) -> None:
        raw = raw_line.decode("utf-8", errors="replace")
        clean = sanitize_log_line(raw, [password])
        if "ERROR:" in raw.upper():
            session.last_error_line = clean
        if AUTH_FAIL_RE.search(raw):
            if session.up_at_mono is None and not session.auth_failed:
                session.auth_failed = True
                if self.circuit_breaker.record_auth_failure():
                    logger.warning("VPN authentication circuit breaker opened.")
        if GATEWAY_HANGUP_RE.search(raw):
            session.hangup_seen = True
        await self._log(session, clean)

    async def _await_tunnel(self, session: ActiveSession, password: str) -> None:
        observed_iface = False
        while raw := await session.process.stdout.readline():
            text = raw.decode("utf-8", errors="replace")
            match = PPP_IFACE_RE.search(text)
            if match:
                observed_iface = match.group(1) == session.iface
            if TUNNEL_UP_RE.search(text):
                self._check_start(session)
                if not observed_iface:
                    raise RuntimeError("The VPN process did not confirm its assigned PPP interface.")
                session.route_task = asyncio.create_task(
                    self.route_manager.add_host_route(self.config.moodle_cidr, session.iface)
                )
                await asyncio.shield(session.route_task)
                self._check_start(session)
                self.circuit_breaker.record_success()
                session.up_at_mono = time.monotonic()
                session.state = "connected"
                await self._log(session, "INFO:   Tunnel is up and running. Moodle split route installed.")
                return
            await self._handle_process_line(session, raw, password)
        raise RuntimeError(session.last_error_line or "openfortivpn exited before establishing the tunnel.")

    async def _run_session(self, session: ActiveSession) -> None:
        failure = None
        exit_code = 1
        session.interruptible = True
        try:
            async with asyncio.timeout(self.config.start_seconds):
                password = await self._connect(session)
                await self._await_tunnel(session, password)
            try:
                async with asyncio.timeout(self.config.max_session_seconds):
                    while raw := await session.process.stdout.readline():
                        await self._handle_process_line(session, raw, password)
                    exit_code = await session.process.wait()
            except TimeoutError:
                session.stop_reason = "max_session_timeout"
                await self._log(session, "INFO:   Max session duration reached.")
        except asyncio.CancelledError:
            if session.up_at_mono is None:
                failure = _error("START_CANCELLED", "VPN startup was cancelled.")
        except CredentialError as exc:
            failure = _error(exc.code, str(exc))
        except FileNotFoundError:
            failure = _error("BINARY_MISSING", "The configured VPN executable is unavailable.")
        except TimeoutError:
            failure = _error("START_FAILED", "The VPN startup deadline elapsed.")
        except Exception as exc:
            message = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
            failure = _error("START_FAILED" if session.up_at_mono is None else "SESSION_FAILED", message)
        finally:
            session.interruptible = False
            session.state = "disconnecting"
            await self._finish_session(session, failure, exit_code)

    @staticmethod
    def _consume_task_result(task: asyncio.Task) -> None:
        with contextlib.suppress(Exception, asyncio.CancelledError):
            task.result()

    async def _finish_session(self, session: ActiveSession, failure: dict | None, exit_code: int) -> None:
        cleanup_errors = []
        if session.credentials_task is not None:
            task = session.credentials_task
            if not task.done():
                task.cancel()
                _, pending = await asyncio.wait({task}, timeout=6)
                if pending:
                    cleanup_errors.append("The OCI credential lookup did not stop.")
                    task.add_done_callback(self._consume_task_result)
            if task.done():
                try:
                    task.result()
                except ProcessCleanupError:
                    cleanup_errors.append("The OCI credential lookup process could not be reaped.")
                except (Exception, asyncio.CancelledError):
                    pass
        owns_route = False
        if session.route_task is not None:
            # Finish a potentially in-flight kernel mutation even when startup was cancelled.
            try:
                await asyncio.wait_for(asyncio.shield(session.route_task), 7)
                owns_route = True
            except RouteAddUncertain:
                owns_route = True
            except ProcessCleanupError:
                owns_route = True
                cleanup_errors.append("The Moodle route command process could not be reaped.")
            except TimeoutError:
                cleanup_errors.append("Moodle route installation did not finish.")
                session.route_task.cancel()
                session.route_task.add_done_callback(self._consume_task_result)
                owns_route = True
            except Exception:
                pass

        if session.process is not None:
            try:
                reaped = await stop_process(session.process, reap_adopted=self._subreaper)
            except Exception:
                reaped = False
            if not reaped:
                cleanup_errors.append("The VPN process group did not exit cleanly.")

        if owns_route:
            try:
                removed = await asyncio.wait_for(
                    self.route_manager.remove_host_route(self.config.moodle_cidr, session.iface), 6
                )
            except Exception:
                removed = False
            if not removed:
                cleanup_errors.append(f"Could not remove Moodle route via {session.iface}.")

        cancelled = failure is not None and failure["code"] == "START_CANCELLED"
        if session.stop_reason == "max_session_timeout":
            self._last_disconnect_reason = "idleTimeout"
        elif session.stop_reason:
            self._last_disconnect_reason = "userRequested"
        elif session.up_at_mono is not None:
            self._last_disconnect_reason = "idleTimeout" if session.hangup_seen else "gatewayClosed"
        if cleanup_errors:
            self._cleanup_error = " ".join(cleanup_errors)
            logger.error(self._cleanup_error)
            self._recent_logs.append(self._cleanup_error)
        self._last_error = self._cleanup_error or (failure["message"] if failure and not cancelled else None)
        self._daemon_state = "error" if self._last_error else "disconnected"
        self._last_session_ended_at = utc_now_iso()
        base = session.up_at_mono or session.started_at_mono
        self._last_session_duration_sec = max(0, round(time.monotonic() - base))
        if self._cleanup_error:
            session.terminal = _error("STOP_FAILED", self._cleanup_error)
        elif failure:
            session.terminal = failure
        else:
            session.terminal = {"type": "exit", "code": 0 if session.stop_reason else exit_code}
        self._session = None
        if not session.stop_on_start_socket:
            await self._send_json(session.writer, session.terminal)
            session.writer.close()

    @staticmethod
    def _release_token_matches(session: ActiveSession, msg: dict[str, Any] | None) -> bool:
        if not isinstance(msg, dict):
            return False
        token = msg.get("release_token")
        owner = msg.get("owner")
        if not isinstance(token, str) or not token:
            return False
        if not isinstance(owner, str) or owner != session.owner:
            return False
        expected = session.release_token
        if not isinstance(expected, str) or not expected:
            return False
        return hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))

    async def _handle_stop(
        self,
        writer: asyncio.StreamWriter,
        *,
        owned: bool,
        msg: dict[str, Any] | None = None,
    ) -> None:
        session = self._session
        if not owned and not _is_admin(writer):
            await self._send_json(writer, _error("FORBIDDEN", "Administrative stop requires root."))
            return
        if session and owned and session.writer is not writer:
            if not self._release_token_matches(session, msg):
                await self._send_json(writer, _error("NOT_OWNER", "Use the connection that started this session."))
                return
        if session and owned and session.leases:
            await self._send_json(writer, _error("SESSION_IN_USE", "Other clients are using this session."))
            return
        same_socket = session is not None and session.writer is writer
        if session:
            session.stop_on_start_socket |= same_socket
            self._request_stop(session, "client_stop")
            await asyncio.shield(session.task)
        if self._cleanup_error:
            await self._send_json(writer, _error("STOP_FAILED", self._cleanup_error))
            return
        if not session:
            self._daemon_state = "disconnected"
            self._last_error = None
        await self._send_json(writer, {
            "type": "stopped", "ok": True, "wasRunning": session is not None, "state": "disconnected",
        })
        if same_socket:
            await self._send_json(writer, session.terminal)

    async def _attach(self, writer: asyncio.StreamWriter) -> None:
        session = self._session
        if not session or session.state != "connected":
            await self._send_json(writer, _error("SESSION_NOT_CONNECTED", "No connected session to reuse."))
            return
        if writer is session.writer:
            await self._send_json(writer, _error("INVALID_REQUEST", "The starting connection already owns this session."))
            return
        lease = session.leases.setdefault(writer, "lease:" + secrets.token_hex(8))
        await self._send_json(writer, {"type": "attached", "client": lease})

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._clients[writer] = asyncio.current_task()
        try:
            while True:
                try:
                    raw_line = await reader.readline()
                except ValueError:
                    await self._send_json(writer, _error("PAYLOAD_TOO_LARGE", "Maximum command size is 65536 bytes."))
                    break
                if not raw_line:
                    break
                if not raw_line.endswith(b"\n"):
                    break
                if not raw_line.strip():
                    continue
                try:
                    msg = json.loads(raw_line.decode("utf-8"))
                except (ValueError, RecursionError):
                    await self._send_json(writer, _error("INVALID_JSON", "Invalid JSON command."))
                    break
                if not isinstance(msg, dict):
                    await self._send_json(writer, _error("INVALID_REQUEST", "Command must be a JSON object."))
                    break
                cmd = msg.get("type")
                if cmd == "status":
                    if msg.get("probe") and not self._stopping:
                        self._last_moodle_reachable = await probe_moodle_tls(
                            self.config.moodle_host, self.config.moodle_port
                        )
                        self._last_moodle_checked_at = utc_now_iso()
                    await self._send_json(writer, self.build_status_payload())
                elif self._stopping:
                    code = "START_CANCELLED" if cmd == "start" else "SERVICE_STOPPING"
                    await self._send_json(writer, _error(code, "The service is shutting down."))
                elif cmd == "start":
                    existing = self._session
                    response = self._reserve_start(msg, reader, writer)
                    if response:
                        await self._send_json(writer, response)
                        if existing is None or existing.writer is not writer:
                            break
                elif cmd == "attach":
                    await self._attach(writer)
                elif cmd in ("stop_owned", "stop"):
                    await self._handle_stop(writer, owned=cmd == "stop_owned", msg=msg)
                    if self._session is None or self._session.writer is not writer:
                        break
                else:
                    await self._send_json(writer, _error("UNKNOWN_COMMAND", "Unknown command type."))
                    break
        except (OSError, asyncio.CancelledError):
            pass
        finally:
            session = self._session
            if session is not None:
                session.leases.pop(writer, None)
                if session.writer is writer and session.up_at_mono is None:
                    self._request_stop(session, "client_closed")
            writer.close()
            with contextlib.suppress(OSError, TimeoutError):
                await asyncio.wait_for(writer.wait_closed(), SEND_TIMEOUT)
            self._clients.pop(writer, None)

    def _resolve_socket_gid(self) -> int | None:
        if not self.config.socket_group:
            return None
        try:
            return grp.getgrnam(self.config.socket_group).gr_gid
        except KeyError:
            raise ValueError(
                f"VPN_HELPER_SOCKET_GROUP refers to an unknown group: {self.config.socket_group!r}"
            ) from None

    @staticmethod
    def _open_trusted_parent_dir(sock_path: str) -> tuple[int, str]:
        return open_trusted_socket_parent(sock_path, error_cls=RuntimeError)

    @staticmethod
    def _acquire_socket_lock(dir_fd: int, basename: str) -> int:
        lock_name = f"{basename}.lock"
        flags = os.O_CREAT | os.O_RDWR
        flags |= getattr(os, "O_NOFOLLOW", 0)
        flags |= getattr(os, "O_CLOEXEC", 0)
        while True:
            lock_fd = os.open(lock_name, flags, 0o600, dir_fd=dir_fd)
            try:
                info = os.fstat(lock_fd)
                if not stat.S_ISREG(info.st_mode):
                    raise RuntimeError("Refusing to use a non-regular socket lock file.")
                os.fchmod(lock_fd, 0o600)
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                try:
                    current = os.lstat(lock_name, dir_fd=dir_fd)
                except FileNotFoundError:
                    current = None
                if (
                    current is None
                    or not stat.S_ISREG(current.st_mode)
                    or (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino)
                ):
                    # The lock entry was replaced while waiting; retry so racers
                    # always serialize on the same inode.
                    with contextlib.suppress(OSError):
                        fcntl.flock(lock_fd, fcntl.LOCK_UN)
                    os.close(lock_fd)
                    continue
                return lock_fd
            except Exception:
                os.close(lock_fd)
                raise

    @staticmethod
    def _socket_listener_is_active(sock_path: str) -> bool:
        """Return True when the socket path accepts connections (or is uncertain)."""
        active, _peer_pid = probe_active_socket_listener(sock_path)
        return active

    @staticmethod
    def _clear_stale_socket_locked(dir_fd: int, basename: str, sock_path: str) -> bool:
        try:
            info = os.lstat(basename, dir_fd=dir_fd)
        except FileNotFoundError:
            return False
        if not stat.S_ISSOCK(info.st_mode):
            raise RuntimeError(
                f"Refusing to remove non-socket entry at socket path {sock_path}; "
                "move it aside before starting the helper."
            )
        if not _probe_socket_is_stale(sock_path):
            return False
        try:
            current = os.lstat(basename, dir_fd=dir_fd)
        except FileNotFoundError:
            return False
        if not stat.S_ISSOCK(current.st_mode) or (current.st_dev, current.st_ino) != (
            info.st_dev,
            info.st_ino,
        ):
            raise RuntimeError(
                f"Refusing to remove changed entry at socket path {sock_path}; "
                "move it aside before starting the helper."
            )
        os.unlink(basename, dir_fd=dir_fd)
        return True

    @staticmethod
    def _cleanup_socket_disabled_kwargs() -> dict[str, bool]:
        try:
            if "cleanup_socket" in inspect.signature(asyncio.start_unix_server).parameters:
                return {"cleanup_socket": False}
            loop = asyncio.get_running_loop()
            if "cleanup_socket" in inspect.signature(loop.create_unix_server).parameters:
                return {"cleanup_socket": False}
        except (TypeError, ValueError, AttributeError, RuntimeError):
            pass
        return {}

    def _remove_owned_socket(self, *, lock_fd: int | None = None) -> None:
        identity = self._socket_identity
        dir_fd = self._socket_dir_fd
        basename = self._socket_basename
        acquired_lock = False
        try:
            if identity is None or dir_fd is None or not basename:
                return
            if lock_fd is None:
                lock_fd = self._acquire_socket_lock(dir_fd, basename)
                acquired_lock = True
            try:
                info = os.lstat(basename, dir_fd=dir_fd)
            except FileNotFoundError:
                return
            if (
                stat.S_ISSOCK(info.st_mode)
                and (info.st_dev, info.st_ino) == identity
                and not self._socket_listener_is_active(self.config.socket_path)
            ):
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(basename, dir_fd=dir_fd)
        finally:
            if acquired_lock and lock_fd is not None:
                with contextlib.suppress(OSError):
                    fcntl.flock(lock_fd, fcntl.LOCK_UN)
                with contextlib.suppress(OSError):
                    os.close(lock_fd)
            self._socket_identity = None
            self._socket_basename = None
            self._socket_dir_fd = None
            if dir_fd is not None:
                with contextlib.suppress(OSError):
                    os.close(dir_fd)

    def _close_listener_and_remove_owned_socket(
        self, server: asyncio.AbstractServer | None
    ) -> None:
        """Unlink our socket and close the listener in one sibling-lock section.

        The owned path is unlinked while the listening socket fd is still open,
        so the kernel cannot free and reuse its inode before the path is gone.
        If a listener was already closed earlier, refuse to unlink a path that
        still has an active listener (for example a replacement daemon).
        """
        identity = self._socket_identity
        dir_fd = self._socket_dir_fd
        basename = self._socket_basename
        sock_path = self.config.socket_path
        lock_fd: int | None = None
        listener_closed = False
        try:
            try:
                if identity is not None and dir_fd is not None and basename:
                    lock_fd = self._acquire_socket_lock(dir_fd, basename)
                    listener_open = server is not None and server.is_serving()
                    try:
                        info = os.lstat(basename, dir_fd=dir_fd)
                    except OSError:
                        info = None
                    if (
                        info is not None
                        and stat.S_ISSOCK(info.st_mode)
                        and (info.st_dev, info.st_ino) == identity
                        and (
                            listener_open
                            or not self._socket_listener_is_active(sock_path)
                        )
                    ):
                        with contextlib.suppress(FileNotFoundError):
                            os.unlink(basename, dir_fd=dir_fd)
                    if server is not None:
                        server.close()
                        listener_closed = True
            finally:
                if server is not None and not listener_closed:
                    server.close()
                if lock_fd is not None:
                    with contextlib.suppress(OSError):
                        fcntl.flock(lock_fd, fcntl.LOCK_UN)
                    with contextlib.suppress(OSError):
                        os.close(lock_fd)
        finally:
            self._socket_identity = None
            self._socket_basename = None
            self._socket_dir_fd = None
            if dir_fd is not None:
                with contextlib.suppress(OSError):
                    os.close(dir_fd)

    async def start_server(self) -> None:
        sock_path = self.config.socket_path
        validate_socket_cb_state_collision(sock_path, self.config.cb_state_path)
        try:
            validate_socket_path(sock_path)
        except ValueError as exc:
            raise RuntimeError(str(exc)) from exc
        socket_gid = self._resolve_socket_gid()
        validate_socket_parent_dir(sock_path, error_cls=RuntimeError)
        dir_fd, basename = self._open_trusted_parent_dir(sock_path)
        local_dir_fd = dir_fd
        lock_fd: int | None = None
        srv_sock: socket.socket | None = None
        previous_umask = os.umask(0o077)
        try:
            lock_fd = self._acquire_socket_lock(dir_fd, basename)
            self._clear_stale_socket_locked(dir_fd, basename, sock_path)
            srv_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                srv_sock.bind(sock_path)
            except OSError as exc:
                if exc.errno == errno.EADDRINUSE:
                    raise RuntimeError(
                        f"Socket {sock_path} is already in use by an active listener."
                    ) from exc
                raise
            info = os.lstat(basename, dir_fd=dir_fd)
            if not stat.S_ISSOCK(info.st_mode):
                raise RuntimeError(
                    f"Server socket {sock_path} was replaced during bind; refusing to continue."
                )
            self._socket_identity = (info.st_dev, info.st_ino)
            self._socket_dir_fd = dir_fd
            self._socket_basename = basename
            local_dir_fd = None
            if socket_gid is not None:
                os.chown(basename, -1, socket_gid, dir_fd=dir_fd)
            os.chmod(basename, self.config.socket_mode, dir_fd=dir_fd)
            # Listen before releasing the lock so a concurrent helper's stale
            # socket probe observes an active listener instead of displacing us.
            srv_sock.listen(socket.SOMAXCONN)
            self._server = await asyncio.start_unix_server(
                self._handle_client,
                sock=srv_sock,
                limit=PAYLOAD_LIMIT,
                start_serving=False,
                **self._cleanup_socket_disabled_kwargs(),
            )
            srv_sock = None
            await self._server.start_serving()
        except Exception:
            if srv_sock is not None:
                with contextlib.suppress(OSError):
                    srv_sock.close()
            if self._server is not None:
                self._server.close()
                self._server = None
            self._remove_owned_socket(lock_fd=lock_fd)
            raise
        finally:
            os.umask(previous_umask)
            if lock_fd is not None:
                with contextlib.suppress(OSError):
                    fcntl.flock(lock_fd, fcntl.LOCK_UN)
                with contextlib.suppress(OSError):
                    os.close(lock_fd)
            if local_dir_fd is not None:
                with contextlib.suppress(OSError):
                    os.close(local_dir_fd)
        logger.info("hoppii-vpn-helper listening on %s", sock_path)

    async def shutdown(self) -> None:
        if self._stopping:
            return
        self._stopping = True
        try:
            # Keep status reachable until teardown has completed. The request
            # handler rejects commands that could start or reuse a session.
            session = self._session
            if session is not None:
                self._request_stop(session, "daemon_shutdown")
                await asyncio.shield(session.task)
        finally:
            server = self._server
            # Serialize socket unlink and listener closure in the same sibling
            # lock critical section so no replacement can take over between
            # closing the listener and removing our socket entry.
            self._close_listener_and_remove_owned_socket(server)
            clients = self._clients.copy()
            for writer in clients:
                writer.close()
            if clients:
                _, pending = await asyncio.wait(clients.values(), timeout=1)
                for task in pending:
                    task.cancel()
            if server is not None:
                try:
                    await asyncio.wait_for(server.wait_closed(), 1)
                except TimeoutError:
                    logger.error("VPN client shutdown exceeded its deadline.")
            self._server = None

    async def serve_forever(self) -> None:
        self._subreaper = enable_child_subreaper()
        await self.start_server()
        stop_event = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, stop_event.set)
        try:
            await stop_event.wait()
        finally:
            await self.shutdown()
