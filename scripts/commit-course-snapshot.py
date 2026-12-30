"""Publish one course snapshot with a revision check and an atomic replacement."""

import fcntl
import json
import os
from pathlib import Path
import stat
import sys
import tempfile


def _is_inside(candidate: Path, base: Path) -> bool:
    try:
        candidate.relative_to(base)
        return True
    except ValueError:
        return False


def _assert_outside_repo_config(target_arg: str) -> None:
    repo_config = Path(__file__).resolve().parent.parent / "config"
    repo_config_resolved = repo_config.resolve(strict=False)
    lexical = Path(os.path.abspath(target_arg))
    resolved = Path(target_arg).resolve(strict=False)
    if (
        _is_inside(lexical, repo_config)
        or _is_inside(lexical, repo_config_resolved)
        or _is_inside(resolved, repo_config)
        or _is_inside(resolved, repo_config_resolved)
    ):
        print("CONFIG_PATH_PROTECTED", file=sys.stderr)
        sys.exit(2)


def _open_lock_file(lock_path: str) -> int:
    try:
        existing = os.lstat(lock_path)
    except FileNotFoundError:
        existing = None
    except OSError as exc:
        print(f"Refusing unsafe lock file path: {exc.strerror or exc}", file=sys.stderr)
        sys.exit(2)
    if existing is not None:
        if stat.S_ISLNK(existing.st_mode):
            print("Refusing symlink lock file path.", file=sys.stderr)
            sys.exit(2)
        if not stat.S_ISREG(existing.st_mode):
            print("Refusing non-regular lock file path.", file=sys.stderr)
            sys.exit(2)
    try:
        fd = os.open(
            lock_path,
            os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
            0o600,
        )
    except OSError as exc:
        print(f"Refusing unsafe lock file path: {exc.strerror or exc}", file=sys.stderr)
        sys.exit(2)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            print("Refusing non-regular lock file path.", file=sys.stderr)
            sys.exit(2)
    except OSError as exc:
        os.close(fd)
        print(f"Refusing unsafe lock file path: {exc.strerror or exc}", file=sys.stderr)
        sys.exit(2)
    return fd


if len(sys.argv) < 2:
    print("Usage: commit-course-snapshot.py <snapshot-file>", file=sys.stderr)
    sys.exit(2)
_assert_outside_repo_config(sys.argv[1])
target = Path(sys.argv[1])
lock_path = str(target) + ".lock"
_assert_outside_repo_config(lock_path)
snapshot = json.load(sys.stdin)
target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
fd = _open_lock_file(lock_path)
with os.fdopen(fd, "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        current = json.loads(target.read_bytes())
    except FileNotFoundError:
        current = {"revision": 0}
    if current["revision"] != snapshot["revision"] - 1:
        print("conflict")
        sys.exit(0)

    # A snapshot has no sidecar data to replay. Publish the entire new state at once.
    with tempfile.NamedTemporaryFile(dir=target.parent, mode="w", encoding="utf-8", delete=False) as tmp:
        try:
            json.dump(snapshot, tmp, ensure_ascii=False, indent=2)
            tmp.write("\n")
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, target)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
    print("committed")
