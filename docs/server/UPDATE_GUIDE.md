# Updating an installed OCRLab server (incremental)

Use this when OCRLab already runs on the company server (`docker-compose.prod.yml`, project `ocrlab`)
and a new approved commit only changes application images and/or configuration. It keeps the
database, `data/storage`, Provider settings and credentials. It is not a new installation and it
never restores a database. If a release adds an Alembic migration, the backend applies it at start;
the backup in step 2 is then the rollback point (say so in the release notes).

## What a release package contains

| File | Purpose |
|---|---|
| `ocrtest-<OLD>..<NEW>.bundle` | Incremental git bundle; needs the server's current commit `<OLD>` |
| `ocrlab-<image>-<NEW>-linux-amd64.tar.gz` | Only the images that changed (built from `git archive <NEW>`, LF content) |
| `IMAGES.txt` | Expected image IDs (index digest; config digest for a classic image store) |
| `SHA256SUMS` | Checksums of every file above |
| `UPDATE_<NEW>_TH.md` | The concrete commands of that release, including any new environment line |

An image that did not change is not shipped: the server re-tags its existing image with the new
version, because Compose uses one `OCRLAB_VERSION` for backend and frontend.

## Steps (on the server, in the OCRLab directory only)

1. **Preflight**: `cd <ocrtest>/app && git rev-parse HEAD` = `<OLD>`; `dc ps` all healthy;
   `docker image ls` shows no other image with the new tags; enough free disk (`df -h .`).
2. **Backup**: `sh deploy/scripts/backup-db.sh <ocrtest>/backups` and check its `.sha256`.
   Copy the three env files to `<ocrtest>/backups/env-<OLD>/` (mode 600). Note the job state:
   wait until no OCR job is `running` (the worker resumes a job after restart, but a quiet moment
   is simpler to verify).
3. **Verify the package**: `sha256sum -c SHA256SUMS`.
4. **Source**: `git fetch <bundle> <branch>` then `git checkout --detach <NEW>`;
   `git status --porcelain --untracked-files=no` is empty.
5. **Images**: before `docker load`, check that no tag in the archive already exists with another ID
   (never overwrite a tag). Load, compare IDs with `IMAGES.txt`, `docker tag` unchanged images.
6. **Configuration**: apply only the lines the release notes name (append; never print the files);
   set `OCRLAB_VERSION=<NEW>` in `.env`. Keep mode 600.
7. **Restart**: `dc up -d --no-build --pull never` (recreates only changed services), then
   `dc ps` until 4/4 healthy.
8. **Verify**: `sh deploy/scripts/verify.sh http://127.0.0.1:<port>/iocrapp` (before the /iocrapp release: without `/iocrapp`) and the release-specific check.
9. **Rollback** (any failure in 7–8): restore the env files from step 2 (or revert the named lines),
   `OCRLAB_VERSION=<OLD>`, `git checkout --detach <OLD>`, `dc up -d --no-build --pull never`,
   `verify.sh`. The old images stay on the server until the owner removes them. Restore the
   database backup only if the release ran a migration and the owner approves.

Never: `docker compose down -v`, prune commands, `rm -rf` in `data/` or `backups/`, editing files of
another project, or exposing a port other than the proxy's.
