#!/bin/sh
# Copy of the OCRLab document storage plus a SHA-256 manifest. Reads the storage folder only.
#   sh deploy/scripts/backup-storage.sh <storage_dir> <backup_dir>
# Restore = extract the archive into an EMPTY folder, then
#   python3 deploy/scripts/storage_manifest.py verify <that folder>/uploads <backup_dir>/<stamp>.manifest.json
# The database (Neon) is backed up by Neon itself (point-in-time restore); this covers files only.
set -eu
src="${1:?storage folder}"; dest="${2:?backup folder}"
here=$(cd "$(dirname "$0")" && pwd)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$dest"
python3 "$here/storage_manifest.py" create "$src/uploads" "$dest/ocrlab-storage-$stamp.manifest.json"
tar -C "$src" --exclude='.preview-cache' -czf "$dest/ocrlab-storage-$stamp.tar.gz" uploads
sha256sum "$dest/ocrlab-storage-$stamp.tar.gz" > "$dest/ocrlab-storage-$stamp.tar.gz.sha256"
echo "backup: $dest/ocrlab-storage-$stamp.tar.gz"
