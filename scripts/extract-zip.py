"""Extract regular members only, into an empty private staging directory."""
import shutil
import stat
import sys
import zipfile
from pathlib import Path, PurePosixPath

target = Path(sys.argv[2])
with zipfile.ZipFile(sys.argv[1]) as archive:
    entries = archive.infolist()
    if len(entries) > 20000 or sum(i.file_size for i in entries) > 1024**3:
        raise ValueError("Archive exceeds extraction limits")
    for info in entries:
        name = PurePosixPath(info.filename)
        mode = stat.S_IFMT(info.external_attr >> 16)
        if (name.is_absolute() or ".." in name.parts or "\\" in info.filename or
                mode not in (0, stat.S_IFDIR, stat.S_IFREG)):
            raise ValueError("Unsafe archive member")
        dest = target / name
        if info.is_dir():
            dest.mkdir(parents=True, exist_ok=True)
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as src, dest.open("xb") as out:
                shutil.copyfileobj(src, out)
sys.stdout.write("UF_EXTRACT_OK")
