"""Serialize manifest commits and replay interrupted artifact publication."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import unicodedata
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

def _is_inside(candidate: Path, base: Path) -> bool:
    try:
        candidate.relative_to(base)
        return True
    except ValueError:
        return False


def _is_repo_config_path(path_arg: str) -> bool:
    repo_config = Path(__file__).resolve().parent.parent / "config"
    repo_config_resolved = repo_config.resolve(strict=False)
    lexical = Path(os.path.abspath(str(path_arg)))
    resolved = Path(str(path_arg)).resolve(strict=False)
    return (
        _is_inside(lexical, repo_config)
        or _is_inside(lexical, repo_config_resolved)
        or _is_inside(resolved, repo_config)
        or _is_inside(resolved, repo_config_resolved)
    )


def _assert_outside_repo_config(path_arg: str, label: str) -> None:
    if _is_repo_config_path(path_arg):
        print(
            f"CONFIG_PATH_PROTECTED: refusing to use {label} inside repository config/.",
            file=sys.stderr,
        )
        sys.exit(2)


def _iter_artifact_records(entries):
    if not isinstance(entries, dict):
        return
    for entry in entries.values():
        if not isinstance(entry, dict):
            continue
        artifacts = entry.get("artifacts")
        if not isinstance(artifacts, list):
            continue
        for art in artifacts:
            if not isinstance(art, dict):
                continue
            yield art
            extracted = art.get("extracted_files")
            if isinstance(extracted, list):
                for member in extracted:
                    if isinstance(member, dict):
                        yield member


def _assert_path_outside_repo_config(path_value, label):
    if isinstance(path_value, str) and path_value.strip() and _is_repo_config_path(path_value):
        raise ValueError(
            f"CONFIG_PATH_PROTECTED: Refusing to use {label} inside repository config/."
        )


def _assert_recorded_entries_outside_repo_config(entries, label):
    for record in _iter_artifact_records(entries):
        for key in ("path", "local_path"):
            _assert_path_outside_repo_config(
                record.get(key), f"{label} artifact metadata ({key})"
            )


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


target = Path(sys.argv[1]).absolute()
pending = target.with_name(target.name + ".pending")
delta = json.load(sys.stdin)


def _validate_artifact_record(item_id, art, label):
    if not isinstance(art, dict):
        raise ValueError(f"Invalid {label} entry for {item_id!r}: artifact must be an object")
    extracted = art.get("extracted_files")
    if extracted is not None:
        if not isinstance(extracted, list):
            raise ValueError(f"Invalid {label} entry for {item_id!r}: extracted_files must be a list or null")
        for member in extracted:
            if not isinstance(member, dict):
                raise ValueError(f"Invalid {label} entry for {item_id!r}: extracted_files item must be an object")


def validate_ledger_entries(entries, label="manifest"):
    if not isinstance(entries, dict):
        raise ValueError(f"Invalid {label}: entries must be an object")
    for item_id, entry in entries.items():
        if not isinstance(entry, dict):
            raise ValueError(f"Invalid {label} entry for {item_id!r}: expected object")
        artifacts = entry.get("artifacts")
        if artifacts is None:
            continue
        if not isinstance(artifacts, list):
            raise ValueError(f"Invalid {label} entry for {item_id!r}: artifacts must be a list or null")
        for art in artifacts:
            _validate_artifact_record(item_id, art, label)


def scrub_legacy_urls(entries):
    validate_ledger_entries(entries)
    for entry in entries.values():
        artifacts = entry.get("artifacts")
        if artifacts is None:
            continue
        for art in artifacts:
            url = art.get("url")
            if not isinstance(url, str) or "?" not in url:
                continue
            parts = urlsplit(url)
            pairs = parse_qsl(parts.query, keep_blank_values=True)
            kept = [(k, v) for k, v in pairs if k.lower() not in {"acs_", "sesskey", "token", "sid", "phpsessid"}]
            if len(kept) != len(pairs):
                art["url"] = urlunsplit(parts._replace(query=urlencode(kept)))


def write_json(path, obj):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as tmp:
        try:
            json.dump(obj, tmp, ensure_ascii=False, indent=2)
            tmp.write("\n")
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def matches(path, expected):
    try:
        st = os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError as exc:
        raise OSError(
            exc.errno,
            f"Cannot stat existing file {path} (possibly offline cloud placeholder or unreadable): {exc.strerror}",
            str(path),
        ) from exc
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return False
    digest = hashlib.sha256()
    try:
        with path.open("rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                digest.update(chunk)
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise OSError(
            exc.errno,
            f"Cannot read existing file {path} (possibly offline cloud placeholder or unreadable): {exc.strerror}",
            str(path),
        ) from exc
    return digest.hexdigest() == expected


NAME_MAX_BYTES = 255
DEFAULT_PATH_MAX_BYTES = 4096
SAFE_PATH_MAX_CAP = 4000


def _get_path_max(root):
    try:
        value = os.pathconf(root, "PC_PATH_MAX")
        if isinstance(value, int) and value > 0:
            return value
    except (OSError, ValueError, AttributeError):
        pass
    return DEFAULT_PATH_MAX_BYTES


def validate_final_path_length(final, root, label="final file path"):
    path_max = _get_path_max(root)
    limit = min(SAFE_PATH_MAX_CAP, path_max - 64) if path_max > 64 else max(1, path_max - 1)
    final_bytes = len(str(final).encode("utf-8"))
    # Reserve space in final.parent for temporary file creation during atomic link publication.
    tmp_bytes = len(str(final.parent).encode("utf-8")) + 1 + 32
    if final_bytes > limit or final_bytes >= path_max or tmp_bytes > limit or tmp_bytes >= path_max:
        raise ValueError(
            f"{label} exceeds maximum safe path length ({max(final_bytes, tmp_bytes)} > {limit} UTF-8 bytes)"
        )


def validate_path_component(component, label="path component"):
    if not isinstance(component, str) or not component or component in (".", ".."):
        raise ValueError(f"Invalid {label}")
    if "/" in component or "\0" in component:
        raise ValueError(f"Invalid separator in {label}")
    if len(component.encode("utf-8")) > NAME_MAX_BYTES:
        raise ValueError(f"{label} exceeds {NAME_MAX_BYTES} UTF-8 bytes")


def validate_dest_components(dest):
    for part in dest.parts:
        if part in (dest.anchor, ""):
            continue
        validate_path_component(part, "destination path component")


def prepare(stage, entries, inputs, dest, root=None):
    """Select immutable paths before publication. Copy recovery data into the journal."""
    validate_dest_components(dest)
    length_root = root if root is not None else dest
    files = []
    reserved = {}
    for item_id, artifacts in inputs.items():
        for art, source in zip(entries[item_id]["artifacts"], artifacts):
            name = art["name"]
            validate_path_component(name, "artifact name")
            path = dest / name
            if path.parent != dest or name in (".", ".."):
                raise ValueError("Invalid artifact name")
            for suffix in ("", "_" + art["sha256"][:8], "_" + art["sha256"]):
                candidate_name = path.stem + suffix + path.suffix
                if len(candidate_name.encode("utf-8")) > NAME_MAX_BYTES:
                    continue
                candidate = path.with_name(candidate_name)
                if candidate in reserved:
                    if reserved[candidate] == art["sha256"]:
                        break
                elif not os.path.lexists(candidate) or matches(candidate, art["sha256"]):
                    break
            else:
                raise ValueError("Artifact filename collision or exceeds maximum byte length")
            validate_path_component(candidate.name, "final artifact name")
            validate_final_path_length(candidate, length_root, "final artifact path")
            reserved[candidate] = art["sha256"]
            art.update(name=candidate.name, path=str(candidate))
            members = [(Path(source), candidate, art["sha256"])]
            if "extracted_files" in art:
                # Never adopt a pre-existing extraction directory: it may contain unrelated files.
                dirname = candidate.stem
                if not dirname.strip("."):
                    raise ValueError("Invalid archive stem")
                validate_path_component(dirname, "archive extraction directory")
                folder = dest / dirname
                while os.path.lexists(folder) or folder in reserved:
                    folder_name = dirname + "-" + os.urandom(6).hex()
                    validate_path_component(folder_name, "archive extraction directory")
                    folder = dest / folder_name
                validate_final_path_length(folder, length_root, "archive extraction directory")
                reserved[folder] = None
                for member in art["extracted_files"]:
                    relative = Path(member["name"])
                    if relative.is_absolute() or ".." in relative.parts:
                        raise ValueError("Invalid archive member")
                    for part in relative.parts:
                        validate_path_component(part, "archive member path component")
                    original = Path(member["path"])
                    final_member = folder / relative
                    validate_final_path_length(final_member, length_root, "archive member path")
                    member["path"] = str(final_member)
                    members.append((original, final_member, member["sha256"]))
            for original, final, digest in members:
                local = stage / str(len(files))
                validate_path_component(local.name, "staged file name")
                validate_path_component(final.name, "final file name")
                validate_final_path_length(final, length_root, "final file path")
                shutil.copyfile(original, local)
                files.append({"src": local.name, "dest": str(final), "sha256": digest})
    return files


def validate_destination(root, dest):
    # The configured root itself may be a mounted/linked directory, but must already exist.
    try:
        root_stat = os.stat(root)
    except FileNotFoundError as exc:
        raise FileNotFoundError(
            f"Destination base_dir does not exist (check base_dir or storage mount): {root}"
        ) from exc
    if not stat.S_ISDIR(root_stat.st_mode):
        raise NotADirectoryError(f"Destination base_dir is not a directory: {root}")
    for parent in (dest, *dest.parents):
        if parent == root:
            return
        try:
            st = os.lstat(parent)
        except FileNotFoundError:
            continue
        except NotADirectoryError as exc:
            raise NotADirectoryError(f"Destination parent path is not a directory: {parent}") from exc
        if stat.S_ISLNK(st.st_mode):
            raise ValueError("Linked path beneath destination root")
        if not stat.S_ISDIR(st.st_mode):
            raise NotADirectoryError(f"Destination parent path is not a directory: {parent}")
    raise ValueError("Path outside destination root")


def publish(doc, transaction):
    _assert_path_outside_repo_config(
        transaction.get("root"), "pending journal base_dir"
    )
    _assert_path_outside_repo_config(
        transaction.get("dest"), "pending journal destination directory"
    )
    _assert_recorded_entries_outside_repo_config(
        transaction.get("entries", {}), "pending journal"
    )
    for spec in transaction["files"]:
        dest = spec.get("dest") if isinstance(spec, dict) else None
        if isinstance(dest, str) and _is_repo_config_path(dest):
            raise ValueError(
                "CONFIG_PATH_PROTECTED: Refusing to publish a file inside repository config/."
            )
    for spec in transaction["files"]:
        final = Path(spec["dest"])
        validate_destination(Path(transaction["root"]), final.parent)
        if matches(final, spec["sha256"]):
            continue
        final.parent.mkdir(parents=True, exist_ok=True)
        # Same-directory hard link publishes a complete file without replacing existing bytes.
        with tempfile.NamedTemporaryFile(dir=final.parent, delete=False) as tmp:
            try:
                with (pending / spec["src"]).open("rb") as src:
                    shutil.copyfileobj(src, tmp)
                tmp.flush()
                os.fsync(tmp.fileno())
                os.link(tmp.name, final)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
    if transaction.get("root"):
        doc["base_dir"] = _canonical_base_dir(transaction["root"])
    doc["entries"].update(transaction["entries"])
    scrub_legacy_urls(doc["entries"])
    doc["updated_at"] = transaction["updated_at"]
    write_json(target, doc)


IS_DARWIN = sys.platform == "darwin"


def _norm_str(p):
    return unicodedata.normalize("NFC", p) if IS_DARWIN else p


def _canonical_base_dir(p):
    raw = os.path.abspath(str(p))
    try:
        raw = os.path.realpath(raw)
    except OSError:
        pass
    return _norm_str(raw)


def _norm_path_variants(p):
    raw = os.path.abspath(str(p))
    variants = {_norm_str(raw)}
    try:
        variants.add(_norm_str(os.path.realpath(raw)))
    except OSError:
        pass
    return variants


def _same_existing_path(a, b):
    try:
        return os.path.samefile(a, b)
    except OSError:
        return None


def _matches_base_dir(candidate, expected_root, expected_variants):
    same = _same_existing_path(candidate, expected_root)
    if same is not None:
        return same
    return not expected_variants.isdisjoint(_norm_path_variants(candidate))


def _is_under_base(file_path, expected_root, base_variants):
    abs_file = os.path.abspath(str(file_path))
    expected_stat = None
    try:
        expected_stat = os.stat(expected_root)
    except OSError:
        pass
    if expected_stat is not None:
        norm_expected = _norm_str(os.path.abspath(str(expected_root)))
        current = os.path.dirname(abs_file)
        while True:
            try:
                st = os.stat(current)
            except OSError:
                st = None
            if st is not None:
                if os.path.samestat(st, expected_stat):
                    return True
                if _norm_str(current) == norm_expected:
                    return False
            parent = os.path.dirname(current)
            if parent == current:
                break
            current = parent
    norm_file = _norm_str(abs_file)
    for base in base_variants:
        try:
            rel = os.path.relpath(norm_file, base)
        except ValueError:
            continue
        if rel not in ("", ".") and not rel.startswith(".." + os.sep) and rel != ".." and not os.path.isabs(rel):
            return True
    return False


def validate_pending_base_dir(transaction, expected_root):
    expected_variants = _norm_path_variants(expected_root)
    tx_root = transaction.get("root")
    if not isinstance(tx_root, str) or not tx_root.strip():
        raise ValueError(
            f"Pending journal {pending} is missing root; refusing to replay against expected base_dir ({expected_root})."
        )
    _assert_path_outside_repo_config(tx_root, "pending journal base_dir")
    if not _matches_base_dir(tx_root, expected_root, expected_variants):
        raise ValueError(
            f"Pending journal root ({tx_root}) does not match expected base_dir ({expected_root}). Refusing to replay {pending}."
        )
    _assert_path_outside_repo_config(
        transaction.get("dest"), "pending journal destination directory"
    )
    _assert_recorded_entries_outside_repo_config(
        transaction.get("entries", {}), "pending journal"
    )
    for spec in transaction.get("files", []):
        dest = spec.get("dest") if isinstance(spec, dict) else None
        _assert_path_outside_repo_config(dest, "pending journal file destination")
        if not isinstance(dest, str) or not dest.strip() or not os.path.isabs(dest) or not _is_under_base(dest, expected_root, expected_variants):
            raise ValueError(
                f"Pending journal file destination ({dest}) does not match expected base_dir ({expected_root}). Refusing to replay {pending}."
            )
    entries = transaction.get("entries")
    if isinstance(entries, dict):
        for entry in entries.values():
            if not isinstance(entry, dict) or entry.get("status") == "unavailable":
                continue
            for art in entry.get("artifacts", []) or []:
                if not isinstance(art, dict):
                    continue
                for file_rec in [art, *(art.get("extracted_files") or [])]:
                    if not isinstance(file_rec, dict):
                        continue
                    fpath = file_rec.get("path")
                    if not isinstance(fpath, str) or not fpath.strip() or not os.path.isabs(fpath):
                        continue
                    if not _is_under_base(fpath, expected_root, expected_variants):
                        raise ValueError(
                            f"Pending journal artifact path ({fpath}) does not match expected base_dir ({expected_root}). Refusing to replay {pending}."
                        )


def validate_ledger_base_dir(doc, expected_root):
    expected_variants = _norm_path_variants(expected_root)
    recorded_base = doc.get("base_dir")
    if isinstance(recorded_base, str) and recorded_base.strip():
        _assert_path_outside_repo_config(recorded_base, "manifest base_dir")
        if not _matches_base_dir(recorded_base, expected_root, expected_variants):
            raise ValueError(
                f"BASE_DIR_MISMATCH: Resolved base_dir ({expected_root}) does not match recorded manifest base_dir ({recorded_base})."
            )
    _assert_recorded_entries_outside_repo_config(doc.get("entries", {}), "manifest")
    for entry in doc.get("entries", {}).values():
        if not isinstance(entry, dict) or entry.get("status") == "unavailable":
            continue
        for art in entry.get("artifacts", []) or []:
            if not isinstance(art, dict):
                continue
            for file_rec in [art, *(art.get("extracted_files") or [])]:
                if not isinstance(file_rec, dict):
                    continue
                fpath = file_rec.get("path")
                if not isinstance(fpath, str) or not fpath.strip() or not os.path.isabs(fpath):
                    continue
                if not _is_under_base(fpath, expected_root, expected_variants):
                    raise ValueError(
                        f"BASE_DIR_MISMATCH: Resolved base_dir ({expected_root}) does not match recorded manifest artifact path ({fpath})."
                    )


def finish_pending(doc, expected_root=None):
    transaction = json.loads((pending / "transaction.json").read_bytes())
    validate_ledger_entries(transaction.get("entries", {}), label="pending journal")
    _assert_path_outside_repo_config(
        transaction.get("root"), "pending journal base_dir"
    )
    _assert_path_outside_repo_config(
        transaction.get("dest"), "pending journal destination directory"
    )
    for spec in transaction.get("files", []):
        if isinstance(spec, dict):
            _assert_path_outside_repo_config(
                spec.get("dest"), "pending journal file destination"
            )
    _assert_recorded_entries_outside_repo_config(
        transaction.get("entries", {}), "pending journal"
    )
    if expected_root is not None:
        validate_pending_base_dir(transaction, expected_root)
    publish(doc, transaction)
    # A crash during cleanup must never leave a partly deleted replay journal.
    with tempfile.TemporaryDirectory(dir=target.parent) as trash:
        pending.rename(Path(trash) / "done")


_assert_outside_repo_config(str(target), "manifest")
_assert_outside_repo_config(str(target) + ".lock", "lock file")
with os.fdopen(_open_lock_file(str(target) + ".lock"), "r+") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    doc = json.loads(target.read_bytes()) if target.exists() else {"version": 1, "entries": {}}
    if doc.get("version") != 1 or not isinstance(doc.get("entries"), dict):
        raise ValueError("Unsupported manifest format")
    validate_ledger_entries(doc["entries"])
    validate_ledger_entries(delta.get("entries", {}), label="commit delta")
    _assert_recorded_entries_outside_repo_config(
        delta.get("entries", {}), "commit delta"
    )
    _assert_path_outside_repo_config(delta.get("root"), "commit delta root")
    _assert_path_outside_repo_config(delta.get("dest"), "commit delta destination")
    if pending.exists():
        finish_pending(doc, expected_root=delta.get("root"))
    if delta.get("root"):
        try:
            validate_ledger_base_dir(doc, delta["root"])
        except ValueError as exc:
            sys.stderr.write(str(exc) + "\n")
            sys.exit(4)
    # Check under the publication lock, before staging files or replacing the
    # journal. Other items may have advanced independently during the download.
    for item_id, previous in delta.pop("previous", {}).items():
        if doc["entries"].get(item_id) != previous:
            sys.exit(3)
    if delta.get("inputs"):
        dest_root = Path(delta["root"])
        validate_destination(dest_root, Path(delta["dest"]))
        with tempfile.TemporaryDirectory(dir=target.parent) as temp:
            stage = Path(temp) / "commit"
            stage.mkdir()
            delta["files"] = prepare(stage, delta["entries"], delta.pop("inputs"), Path(delta.pop("dest")), root=dest_root)
            for spec in delta["files"]:
                final_path = Path(spec["dest"])
                _assert_path_outside_repo_config(
                    str(final_path), "pending journal file destination"
                )
                validate_destination(dest_root, final_path.parent)
                validate_final_path_length(final_path, dest_root, "final file path")
            _assert_recorded_entries_outside_repo_config(
                delta.get("entries", {}), "pending journal"
            )
            _assert_path_outside_repo_config(
                delta.get("dest"), "pending journal destination directory"
            )
            write_json(stage / "transaction.json", delta)
            stage.rename(pending)
        finish_pending(doc)
    elif delta["entries"]:
        publish(doc, dict(delta, files=[]))
    print(json.dumps(delta["entries"], ensure_ascii=False))
