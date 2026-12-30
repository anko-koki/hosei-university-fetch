"""Auth-failure circuit breaker to prevent university SSO account lockouts."""

from __future__ import annotations

import json
import logging
import math
import os
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from .config import MAX_CB_COOLDOWN_SECONDS, validate_cb_state_target

logger = logging.getLogger(__name__)


def _validate_cb_state_payload(state: object) -> tuple[int, int | float | None]:
    if not isinstance(state, dict):
        raise ValueError("Invalid authentication circuit breaker state: expected a JSON object.")
    if "failures" not in state or "open_until" not in state:
        raise ValueError(
            "Invalid authentication circuit breaker state: missing required failures/open_until fields."
        )
    failures = state["failures"]
    deadline = state["open_until"]
    if type(failures) is not int or failures < 0:
        raise ValueError(
            "Invalid authentication circuit breaker state: failures must be a non-negative integer."
        )
    if deadline is not None:
        if type(deadline) not in (int, float) or not math.isfinite(deadline):
            raise ValueError(
                "Invalid authentication circuit breaker state: open_until must be a finite number or null."
            )
        if deadline < 0:
            raise ValueError(
                "Invalid authentication circuit breaker state: open_until must be a non-negative finite number or null."
            )
        try:
            datetime.fromtimestamp(deadline, tz=timezone.utc)
        except (ValueError, OverflowError, OSError):
            raise ValueError(
                "Invalid authentication circuit breaker state: open_until is outside the supported UTC timestamp range."
            ) from None
    return failures, deadline


def validate_cb_state_file_contents(path: str | os.PathLike[str]) -> None:
    """Non-mutating validation of an existing circuit-breaker state file."""
    state_path = Path(path)
    try:
        raw = state_path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return
    except (OSError, UnicodeError) as exc:
        raise ValueError(
            "Authentication circuit breaker state file could not be read."
        ) from None
    try:
        state = json.loads(raw)
    except (TypeError, ValueError, RecursionError):
        raise ValueError(
            "Invalid authentication circuit breaker state file: malformed JSON."
        ) from None
    _validate_cb_state_payload(state)


class AuthCircuitBreaker:
    """Tracks consecutive VPN authentication failures and trips for a cooldown window."""

    def __init__(
        self,
        *,
        threshold: int = 3,
        cooldown_seconds: int = 900,
        clock: Callable[[], float] | None = None,
        wall_clock: Callable[[], float] | None = None,
        state_path: str | None = None,
    ) -> None:
        self.threshold = max(1, int(threshold))
        normalized_cooldown = max(1, int(cooldown_seconds))
        if normalized_cooldown > MAX_CB_COOLDOWN_SECONDS:
            raise ValueError(
                "VPN_HELPER_CB_COOLDOWN_SECONDS must be in the range "
                f"1..{MAX_CB_COOLDOWN_SECONDS}."
            )
        self.cooldown_seconds = normalized_cooldown
        self._clock = clock or time.monotonic
        self._wall_clock = wall_clock or time.time
        self._consecutive_failures = 0
        self._open_until_mono: float | None = None
        self._open_until_wall: float | None = None
        if state_path:
            validate_cb_state_target(state_path)
        self._state_path = Path(state_path) if state_path else None
        self._storage_error = False
        self._load()

    def _load(self) -> None:
        if self._state_path is None:
            return
        try:
            raw = self._state_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return
        except UnicodeError:
            raise ValueError("Invalid authentication circuit breaker state.") from None
        try:
            state = json.loads(raw)
            failures, deadline = _validate_cb_state_payload(state)
        except (ValueError, RecursionError):
            raise ValueError("Invalid authentication circuit breaker state.") from None
        self._consecutive_failures = failures
        self._open_until_wall = deadline
        if deadline is not None:
            self._open_until_mono = self._clock() + max(0, deadline - self._wall_clock())
        elif failures >= self.threshold:
            self._open_until_wall = self._wall_clock() + self.cooldown_seconds
            self._open_until_mono = self._clock() + self.cooldown_seconds
            self._save()
        self._expire_if_elapsed()

    def _save(self) -> None:
        if self._state_path is None:
            return
        path = self._state_path
        temp = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
                temp = Path(stream.name)
                json.dump(
                    {"failures": self._consecutive_failures, "open_until": self._open_until_wall},
                    stream,
                )
                stream.flush()
                os.fsync(stream.fileno())
            temp.replace(path)
            fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        except OSError as exc:
            self._storage_error = True
            logger.error("Could not persist authentication circuit breaker: %s", exc)
            raise RuntimeError("Could not persist authentication circuit breaker.") from None
        finally:
            if temp is not None:
                temp.unlink(missing_ok=True)

    def _expire_if_elapsed(self) -> None:
        if self._open_until_mono is not None and self._clock() >= self._open_until_mono:
            self._open_until_mono = None
            self._open_until_wall = None
            self._consecutive_failures = 0
            try:
                self._save()
            except RuntimeError:
                pass

    def is_open(self) -> bool:
        self._expire_if_elapsed()
        return self._storage_error or self._open_until_mono is not None

    def remaining_seconds(self) -> int:
        self._expire_if_elapsed()
        if self._open_until_mono is None:
            return 0
        rem = self._open_until_mono - self._clock()
        return max(0, int(rem + 0.999))

    def record_auth_failure(self) -> bool:
        """Record an authentication failure. Returns True if the circuit is now open."""
        self._expire_if_elapsed()
        self._consecutive_failures += 1
        if self._consecutive_failures >= self.threshold:
            self._open_until_mono = self._clock() + self.cooldown_seconds
            self._open_until_wall = self._wall_clock() + self.cooldown_seconds
        self._save()
        return self._open_until_mono is not None

    def record_success(self) -> None:
        """Reset failure counter after a successful tunnel establishment."""
        self._consecutive_failures = 0
        self._open_until_mono = None
        self._open_until_wall = None
        self._save()

    def to_status_dict(self) -> dict:
        self._expire_if_elapsed()
        is_open = self.is_open()
        open_until_iso = None
        if is_open and self._open_until_wall is not None:
            open_until_iso = (
                datetime.fromtimestamp(self._open_until_wall, tz=timezone.utc)
                .isoformat()
                .replace("+00:00", "Z")
            )
        return {
            "open": is_open,
            "storageError": self._storage_error,
            "consecutiveFailures": self._consecutive_failures,
            "threshold": self.threshold,
            "cooldownSeconds": self.cooldown_seconds,
            "openUntil": open_until_iso,
            "remainingSeconds": self.remaining_seconds(),
        }
