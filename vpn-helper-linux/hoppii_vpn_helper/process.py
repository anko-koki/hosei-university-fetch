"""Bounded cleanup for subprocesses and their process groups."""

import asyncio
import contextlib
import ctypes
import os
import signal
import sys
import time
from pathlib import Path


def _signal_group(pid: int, sig: int) -> bool:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        return False
    return True


def enable_child_subreaper() -> bool:
    if sys.platform != "linux":
        return False
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "Could not enable child subreaping.")
    return True


def _reap_adopted_children(leader: int, sig: int) -> bool:
    # The daemon serializes subprocesses and joins its route command before
    # reaching this point. The VPN leader is owned by asyncio's child watcher.
    pid = os.getpid()
    children = Path(f"/proc/{pid}/task/{pid}/children").read_text().split()
    found = False
    for child in map(int, children):
        if child == leader:
            continue
        found = True
        try:
            fd = os.pidfd_open(child)
        except ProcessLookupError:
            continue
        try:
            exited = os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            if exited is None:
                signal.pidfd_send_signal(fd, sig)
            else:
                os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG)
        except (ChildProcessError, ProcessLookupError):
            continue
        finally:
            os.close(fd)
    return found


async def _group_gone(
    proc: asyncio.subprocess.Process, timeout: float, sig: int, reap_adopted: bool,
) -> bool:
    deadline = time.monotonic() + timeout
    while True:
        if proc.returncode is not None:
            adopted_live = reap_adopted and _reap_adopted_children(proc.pid, sig)
            if not adopted_live and not _signal_group(proc.pid, 0):
                return True
        if time.monotonic() >= deadline:
            return False
        await asyncio.sleep(0.05)


async def stop_process(proc: asyncio.subprocess.Process, *, reap_adopted: bool = False) -> bool:
    # Drain stdout so a full asyncio pipe cannot prevent transport shutdown.
    async def discard_output(stream: asyncio.StreamReader) -> None:
        while await stream.read(65536):
            pass

    drains = [
        asyncio.create_task(discard_output(stream))
        for stream in (proc.stdout, proc.stderr) if stream is not None
    ]
    try:
        _signal_group(proc.pid, signal.SIGTERM)
        if not await _group_gone(proc, 3, signal.SIGTERM, reap_adopted):
            _signal_group(proc.pid, signal.SIGKILL)
            if not await _group_gone(proc, 1, signal.SIGKILL, reap_adopted):
                return False
        await asyncio.wait_for(proc.wait(), 1)
        return True
    except TimeoutError:
        return False
    finally:
        for drain in drains:
            drain.cancel()
        await asyncio.gather(*drains, return_exceptions=True)


class ProcessCleanupError(RuntimeError):
    """A helper subprocess could not be terminated and reaped."""


async def capture(*argv: str, timeout: float, env: dict[str, str] | None = None) -> tuple[int, bytes, bytes]:
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
        env=env,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout)
        return proc.returncode, stdout, stderr
    finally:
        if proc.returncode is None or _signal_group(proc.pid, 0):
            try:
                reaped = await stop_process(proc)
            except (Exception, asyncio.CancelledError) as exc:
                raise ProcessCleanupError("An auxiliary process group could not be reaped.") from exc
            if not reaped:
                raise ProcessCleanupError("An auxiliary process group could not be reaped.")
