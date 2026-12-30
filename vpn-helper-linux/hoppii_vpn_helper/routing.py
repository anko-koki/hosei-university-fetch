"""Manage a session's exclusively added Moodle route."""

from __future__ import annotations

import ipaddress
import re

from .process import capture

# Private route protocol marker. The unique PPP device further scopes deletion.
ROUTE_PROTOCOL = "242"
PPP_IFACE = re.compile(r"ppp[0-9a-f]{10}")


def validate_host_cidr(cidr: str) -> str:
    net = ipaddress.IPv4Network(cidr, strict=True)
    if net.prefixlen != 32 or net.network_address.is_unspecified:
        raise ValueError("Moodle route must be a nonzero IPv4 /32.")
    return str(net)


class RouteAddUncertain(RuntimeError):
    """The add command timed out and the session may own a route."""


class SplitRouteManager:
    def __init__(self, cidr: str, ip_bin: str = "/usr/sbin/ip") -> None:
        self.cidr = validate_host_cidr(cidr)
        self.ip_bin = ip_bin

    async def _run_ip(self, *args: str) -> tuple[int, bytes, bytes]:
        return await capture(self.ip_bin, "-4", "route", *args, timeout=1)

    def _route_args(self, iface: str) -> tuple[str, ...]:
        if not PPP_IFACE.fullmatch(iface):
            raise ValueError("Invalid session PPP interface.")
        return ("table", "main", self.cidr, "dev", iface, "proto", ROUTE_PROTOCOL)

    async def add_host_route(self, cidr: str, iface: str) -> None:
        if cidr != self.cidr:
            raise ValueError("Route is outside the configured Moodle target.")
        args = self._route_args(iface)
        rc, stdout, _ = await self._run_ip("show", "table", "all", "exact", self.cidr)
        if rc or stdout:
            raise RuntimeError("An existing Moodle host route blocks startup, or route lookup failed.")
        try:
            rc, _, stderr = await self._run_ip("add", *args)
        except TimeoutError as exc:
            raise RouteAddUncertain("Adding the Moodle route timed out.") from exc
        if rc:
            raise RuntimeError(f"Adding the Moodle route failed: {stderr.decode(errors='replace').strip()}")

    async def remove_host_route(self, cidr: str, iface: str) -> bool:
        if cidr != self.cidr:
            raise ValueError("Route is outside the configured Moodle target.")
        rc, _, stderr = await self._run_ip("del", *self._route_args(iface))
        return rc == 0 or any(
            error in stderr.lower()
            for error in (b"no such process", b"cannot find device", b"no such device")
        )
