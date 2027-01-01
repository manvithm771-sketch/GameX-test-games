#!/usr/bin/env python3
import shutil, sys, zipfile
from pathlib import Path, PurePosixPath

MAX_BYTES = 250 * 1024 * 1024
MAX_FILES = 5000

def fail(message):
    raise SystemExit('ERROR: ' + message)

def validate_name(name):
    p = PurePosixPath(name)
    if p.is_absolute() or '..' in p.parts or chr(92) in name:
        fail('Unsafe path: ' + name)
    return p

if len(sys.argv) != 3:
    fail('Usage: prepare_game.py INPUT.zip_OR_DIRECTORY OUTPUT_DIR')

source, destination = Path(sys.argv[1]), Path(sys.argv[2])
if not source.exists():
    fail('Input not found: ' + str(source))
if destination.exists():
    shutil.rmtree(destination)
destination.mkdir(parents=True)

if source.is_dir():
    files = [p for p in source.rglob('*') if p.is_file()]
    if not files or len(files) > MAX_FILES:
        fail('Empty game directory or too many files (maximum 5000)')
    total = 0
    for p in files:
        rel = p.relative_to(source)
        validate_name(rel.as_posix())
        if p.is_symlink():
            fail('Symbolic links are not allowed')
        total += p.stat().st_size
        if total > MAX_BYTES:
            fail('Game directory exceeds 250 MiB')
        target = destination / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(p, target)
    if not (destination / 'index.html').is_file():
        fail('Extracted game must contain incoming/index.html')
    print(f'Validated and staged {len(files)} extracted game files')
elif source.is_file():
    try:
        with zipfile.ZipFile(source) as zf:
            files = [x for x in zf.infolist() if not x.is_dir()]
            if not files or len(files) > MAX_FILES:
                fail('Empty ZIP or too many files (maximum 5000)')
            if sum(x.file_size for x in files) > MAX_BYTES:
                fail('Uncompressed ZIP exceeds 250 MiB')
            for x in files:
                p = validate_name(x.filename)
                if ((x.external_attr >> 16) & 0o170000) == 0o120000:
                    fail('Symbolic links are not allowed')
            candidates = [x.filename for x in files if PurePosixPath(x.filename).name.lower() == 'index.html']
            roots = [x for x in candidates if len(PurePosixPath(x).parts) == 1]
            if len(roots) == 1:
                entry = roots[0]
            elif len(candidates) == 1:
                entry = candidates[0]
            else:
                fail('Need exactly one index.html, preferably at ZIP root')
            prefix = str(PurePosixPath(entry).parent)
            if prefix == '.':
                prefix = ''
            for x in files:
                p = PurePosixPath(x.filename)
                if prefix:
                    if not x.filename.startswith(prefix + '/'):
                        continue
                    p = PurePosixPath(*p.parts[len(PurePosixPath(prefix).parts):])
                target = destination.joinpath(*p.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(x) as src, target.open('wb') as dst:
                    shutil.copyfileobj(src, dst)
            if not (destination / 'index.html').is_file():
                fail('Failed to stage index.html')
            print(f'Validated and staged {len(files)} ZIP files; entry={entry}')
    except zipfile.BadZipFile:
        fail('Uploaded file is not a valid ZIP')
else:
    fail('Input must be a ZIP file or an extracted directory')
