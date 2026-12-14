#!/usr/bin/env python3
"""SHA-256 manifest of an OCRLab storage folder, for copying documents between hosts.

  python3 storage_manifest.py create <storage_dir> <manifest.json>
  python3 storage_manifest.py verify <storage_dir> <manifest.json>

create records every regular file (relative path, size, sha256). verify reports files that are
missing, have a different size or hash, or are new. It never writes into, moves or deletes files
in the storage folder. Exit code 0 only when every manifest entry matches.
"""
import hashlib
import json
import os
import sys
from datetime import datetime, timezone


def digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def scan(root):
    files = {}
    for folder, dirs, names in os.walk(root):
        dirs.sort()
        for name in sorted(names):
            path = os.path.join(folder, name)
            if os.path.islink(path) or not os.path.isfile(path):
                continue
            rel = os.path.relpath(path, root).replace(os.sep, "/")
            # The page-preview cache is rebuilt on demand and is not part of the documents.
            if rel.startswith(".preview-cache/") or "/.preview-cache/" in rel:
                continue
            files[rel] = {"size": os.path.getsize(path), "sha256": digest(path)}
    return files


def main(argv):
    if len(argv) != 4 or argv[1] not in {"create", "verify"}:
        sys.exit(__doc__)
    mode, root, manifest = argv[1:]
    if not os.path.isdir(root):
        sys.exit(f"not a folder: {root}")
    files = scan(root)
    if mode == "create":
        doc = {"created_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
               "file_count": len(files), "total_bytes": sum(f["size"] for f in files.values()), "files": files}
        with open(manifest, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=1, sort_keys=True)
        print(f"{len(files)} files, {doc['total_bytes']} bytes -> {manifest}")
        return 0
    with open(manifest, encoding="utf-8") as f:
        expected = json.load(f)["files"]
    missing = sorted(set(expected) - set(files))
    changed = sorted(k for k in set(expected) & set(files) if expected[k] != files[k])
    extra = sorted(set(files) - set(expected))
    for label, items in (("MISSING", missing), ("CHANGED", changed), ("NEW", extra)):
        for item in items:
            print(f"{label} {item}")
    ok = len(expected) - len(missing) - len(changed)
    print(f"matched {ok}/{len(expected)}; missing {len(missing)}; changed {len(changed)}; new {len(extra)}")
    return 0 if not missing and not changed else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
