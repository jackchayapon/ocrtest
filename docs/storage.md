# Uploaded files

The database stores a document's name, size, checksum and OCR results. The file itself (image or
PDF) is stored only as `{document id}.png` or `.pdf` in `STORAGE_PATH`, default
`/app/storage/uploads`. `.preview-cache` in the same folder (at most 16 rendered PDF pages) can be
deleted at any time.

A container's own disk is discarded on every deployment and restart. Uploads survive only on a
mounted volume.

## Railway

| Setting | Value |
|---|---|
| Service | `ocrtest`, production environment |
| Mount path | `/app/storage` |
| Variables | none; `STORAGE_PATH` stays unset |

Railway mounts a volume owned by root. `backend/docker-entrypoint.sh` gives the uploads folder to
the application user (uid 10001) and then runs the application as that user, so
`RAILWAY_RUN_UID` is not needed. **Deploy an image that has this script before attaching the
volume**: an older image runs as uid 10001 from the start, cannot create the folder on the volume
and does not start.

Attaching the volume redeploys the service, and a service with a volume is stopped before its
next version starts: expect a short interruption on each deployment. A volume allows one replica.

### First migration

1. Save every file that still exists: `GET /api/documents/{id}/image` returns the stored bytes of
   an image (compare them with the document's `sha256`). For a PDF it returns a rendered page, not
   the file.
2. Deploy the image with the entry script; check `/api/health`.
3. Attach the volume at `/app/storage`; wait for the redeployment; check `/api/health`.
4. Put the saved files back: `railway volume files upload <file> /uploads/<storage_key>`.
5. Open a restored document, redeploy once more and open it again.

A document whose file is gone keeps its record, results, Ground Truth and reports. Do not delete
the record. Its image can be shown again only if the same file is put back under its storage key.

### Rolling back

Once an image with the entry script has started on the volume, the uploads folder belongs to the
application user and an older image runs on the same volume unchanged (verified with the image of
`97b0e50`). Removing the mount does not delete the volume, but its files are not visible until it
is mounted again.
