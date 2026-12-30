"""CLI entrypoint for running the daemon or querying its Unix socket."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import socket
import sys
from dataclasses import replace

from .config import HelperConfig, resolve_socket_path
from .daemon import VpnHelperDaemon


def _send_one_shot(socket_path: str, payload: dict, timeout: float = 5.0) -> dict:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        sock.connect(socket_path)
        sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        chunks: list[bytes] = []
        while True:
            data = sock.recv(4096)
            if not data:
                break
            chunks.append(data)
            if b"\n" in data:
                break
    raw = b"".join(chunks).decode("utf-8", errors="replace").splitlines()
    if not raw:
        raise RuntimeError("Empty response from helper socket")
    return json.loads(raw[0])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="hoppii-vpn-helper",
        description="Linux Hoppi VPN helper daemon (protocol-compatible with Mac helper).",
    )
    sub = parser.add_subparsers(dest="command")

    p_serve = sub.add_parser("serve", help="Run the Unix-socket daemon (default)")
    p_serve.add_argument("--socket-path", help="Override Unix socket path")

    p_status = sub.add_parser("status", help="Query helper status over Unix socket")
    p_status.add_argument("--socket-path", help="Override Unix socket path")

    p_stop = sub.add_parser("stop", help="Stop the VPN session as root")
    p_stop.add_argument("--socket-path", help="Override Unix socket path")

    args = parser.parse_args(argv)
    cmd = args.command or "serve"
    socket_override = getattr(args, "socket_path", None)

    if cmd == "serve":
        try:
            cfg = HelperConfig.from_env()
            if socket_override is not None:
                socket_path = resolve_socket_path(socket_override)
                if socket_path != cfg.socket_path:
                    cfg = replace(cfg, socket_path=socket_path)
        except ValueError as exc:
            parser.error(str(exc))
        logging.basicConfig(
            level=logging.INFO,
            format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        )
        daemon = VpnHelperDaemon(cfg)
        asyncio.run(daemon.serve_forever())
        return 0

    # status/stop only need the socket path, not daemon credentials or ports.
    try:
        socket_path = resolve_socket_path(socket_override)
    except ValueError as exc:
        parser.error(str(exc))

    if cmd == "status":
        resp = _send_one_shot(socket_path, {"type": "status"})
        print(json.dumps(resp, ensure_ascii=False, indent=2))
        return 0

    if cmd == "stop":
        resp = _send_one_shot(socket_path, {"type": "stop"}, timeout=20.0)
        print(json.dumps(resp, ensure_ascii=False, indent=2))
        return 0 if resp.get("type") == "stopped" else 1

    return 1


if __name__ == "__main__":
    sys.exit(main())
