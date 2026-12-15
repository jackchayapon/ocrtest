# OCRLab — คู่มือติดตั้งบน Server บริษัท (Docker Compose)

ใช้คู่กับ: SERVER_REQUIREMENTS.md (สเปก + ค่าที่แนะนำ), PORT_AND_NETWORK_CONFIGURATION.md (port/network), MIGRATION_RUNBOOK.md (ลำดับ cutover), ROLLBACK_GUIDE.md
IT รับผิดชอบ: port บน host, URL/DNS, reverse proxy กลาง, HTTPS, firewall, การควบคุมการเข้าถึง และทรัพยากรเครื่อง

## 1. ส่วนประกอบ

| service | image | หน้าที่ | port | limit เริ่มต้น |
|---|---|---|---|---|
| `proxy` | `nginx:1.29-alpine` | same-origin ใต้ context root `/iocrapp`: `/iocrapp` → frontend, `/iocrapp/api/` → backend `/api/`, `/` → redirect `/iocrapp` | publish เฉพาะตัวนี้ (`OCRLAB_HTTP_BIND:OCRLAB_HTTP_PORT`) | 128 MiB |
| `frontend` | `ocrlab-frontend:<version>` (Next.js standalone) | หน้าเว็บ | 3000 ภายใน | 512 MiB |
| `backend` | `ocrlab-backend:<version>` (uvicorn 1 process, uid 10001) | API + OCR job consumer + ไฟล์เอกสาร | 8000 ภายใน | 1 GiB, 2 CPU |
| `postgres` | `postgres:18-alpine` (PostgreSQL 18.7) | ฐานข้อมูล | 5432 เฉพาะ network `db` (internal, ไม่ publish) | 1 GiB, 2 CPU |

Network: `app` (proxy ↔ frontend ↔ backend) และ `db` (`internal: true` — backend ↔ postgres เท่านั้น ไม่มีทางออกนอกเครื่อง)
Backend รอ postgres `healthy` ก่อน start แล้วรัน Alembic migration อัตโนมัติ

**PostgreSQL 18:** volume mount ที่ `/var/lib/postgresql` (ไม่ใช่ `/var/lib/postgresql/data` แบบ image รุ่น ≤ 17) ข้อมูลจริงอยู่ที่ `/var/lib/postgresql/18/docker` (ยืนยันแล้ว)
**ห้ามชี้ `OCRLAB_PGDATA_DIR` ไปที่โฟลเดอร์ข้อมูลของ PostgreSQL รุ่นอื่น (เช่น 17)** — PostgreSQL อ่านข้อมูลข้าม major version ไม่ได้; ย้ายข้อมูลด้วย dump/restore เท่านั้น (ข้อ 4.2)

## 2. โครงสร้างโฟลเดอร์บน server (แนะนำ)

```
/srv/ocrlab/
  app/                    ← git checkout (ไม่มี secret)
    docker-compose.prod.yml
    .env                  ← ค่าไม่ลับของ compose (ไม่ commit)
    deploy/production.env ← secret ของ backend, chmod 600 (ไม่ commit; .gitignore กันไว้)
    deploy/postgres.env   ← user/password ของ PostgreSQL, chmod 600 (ไม่ commit)
  pgdata/                 ← ข้อมูล PostgreSQL 18 (bind mount → /var/lib/postgresql)
  storage/uploads/        ← ไฟล์เอกสาร (bind mount → /app/storage ใน backend)
  backups/                ← ผล backup-db.sh / backup-storage.sh
```

## 3. ตัวแปร

`/srv/ocrlab/app/.env` (อ่านโดย docker compose, ไม่ลับ):

| ชื่อ | ค่าเริ่มต้น | ความหมาย |
|---|---|---|
| `OCRLAB_PGDATA_DIR` | `./pgdata` | ข้อมูล PostgreSQL — แนะนำ `/srv/ocrlab/pgdata` (โฟลเดอร์ใหม่ว่าง) |
| `OCRLAB_STORAGE_DIR` | `./storage` | ไฟล์เอกสาร — แนะนำ `/srv/ocrlab/storage` |
| `OCRLAB_HTTP_BIND` / `OCRLAB_HTTP_PORT` | `127.0.0.1` / `8080` | IP และ port ที่ proxy ฟัง — ใช้ค่าที่ IT กำหนด |
| `OCRLAB_VERSION` | `local` | tag ของ image (แนะนำ git SHA) |
| `OCRLAB_BACKEND_MEMORY` / `OCRLAB_BACKEND_CPUS` | `1g` / `2` | |
| `OCRLAB_DB_MEMORY` / `OCRLAB_DB_CPUS` | `1g` / `2` | |
| `OCRLAB_FRONTEND_MEMORY` | `512m` | |

`deploy/postgres.env` (แม่แบบ `deploy/postgres.env.example`): `POSTGRES_USER=ocrlab`, `POSTGRES_PASSWORD=<สุ่ม เช่น openssl rand -hex 24>`, `POSTGRES_DB=ocrlab` — ใช้ตอนสร้าง DB ครั้งแรกเท่านั้น (เปลี่ยนภายหลังต้องใช้ `ALTER ROLE`)

`deploy/production.env` (แม่แบบ `deploy/production.env.example`, ค่าอยู่ที่เจ้าของระบบ):

- `DATABASE_URL=postgresql+psycopg://ocrlab:<password เดียวกับ postgres.env>@postgres:5432/ocrlab` (ไม่ต้อง sslmode — ไม่ออกนอก network `db`)
- Secret: `MODEL_GATEWAY_API_KEY`, `EXTERNAL_OCR_ENCRYPTION_KEYS` (**ค่าเดิมจาก production** ไม่งั้น Provider ที่บันทึกไว้ถอดรหัสไม่ได้)
- Gateway: `MODEL_GATEWAY_BASE_URL`, `MODEL_GATEWAY_SERVICE_PREFIXES`, `MODEL_GATEWAY_TIMEOUT_SECONDS`, `HUTCH_*`, `MINT_*` (ค่าเดิมจาก Railway)
- Web: `CORS_ORIGINS=https://<URL ที่ IT กำหนด>`, `PDF_RENDER_DPI`
- Job: `OCR_JOBS_ENABLED=true`, `OCR_JOB_QUEUE=` (ว่าง)
- Capacity: `OCR_JOB_MAX_FIELDS` (80, สูงสุด 240), `OCR_QUEUE_CAPACITY` (5), `OCR_GATEWAY_BATCH_SIZE` (ไม่ต้องใส่ = 16; `1` = ส่ง REC ทีละบรรทัดแบบเดิม) — ดู SERVER_REQUIREMENTS ข้อ 3
- ตั้งใน compose แล้ว: `STORAGE_MODE=local`, `STORAGE_PATH=/app/storage/uploads`
- ไม่ต้องย้ายจาก Railway: `PORT`, `NEXT_PUBLIC_API_BASE_URL`, `MAX_UPLOAD_MB`, `MAX_IMAGE_*`, `MAX_PDF_PAGES`, `MODEL_GATEWAY_MAX_RESPONSE_MB`, `MAX_JOB_FIELDS`/`MAX_JOB_UNITS` (ชื่อเก่า ไม่มีผล)

## 4. คำสั่ง

ทุกคำสั่งรันที่ `/srv/ocrlab/app` ใช้ตัวย่อ `dc="docker compose -f docker-compose.prod.yml"`

### 4.1 ติดตั้งครั้งแรก — DB ว่าง (เริ่มใหม่ ไม่มีข้อมูลเดิม)

```sh
$dc up -d --build                 # postgres สร้าง DB ว่าง → backend รอ healthy → Alembic สร้างตาราง
$dc ps                            # รอทุกตัว healthy
sh deploy/scripts/verify.sh http://127.0.0.1:${OCRLAB_HTTP_PORT:-8080}/iocrapp
```

### 4.2 ติดตั้งพร้อมข้อมูลเดิม — restore dump (**ต้องทำก่อน backend start ครั้งแรก**)

backend สร้างตารางและข้อมูลเริ่มต้นทันทีที่ start ถ้า restore หลังจากนั้นจะชนกัน

```sh
sha256sum -c ocrlab-production.dump.sha256               # ตรวจไฟล์ (ถ้ามีไฟล์ hash)
$dc up -d postgres                                       # เฉพาะ postgres, OCRLAB_PGDATA_DIR ต้องเป็นโฟลเดอร์ว่าง
$dc ps postgres                                          # รอ healthy
$dc exec -T postgres pg_restore -l < ocrlab-production.dump | head      # อ่าน dump ได้ (pg_restore 18 ใน container)
$dc exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    --no-owner --no-privileges --exit-on-error --single-transaction' < ocrlab-production.dump
$dc exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\dt" -c "select version_num from alembic_version"'
$dc up -d                                                # ที่เหลือ; backend ใช้ schema ที่ restore มา
sh deploy/scripts/verify.sh http://127.0.0.1:${OCRLAB_HTTP_PORT:-8080}/iocrapp
```

- `--no-owner --no-privileges`: dump จาก Neon เป็นของ role `neondb_owner` ซึ่งไม่มีบน server — ตารางจะเป็นของ `POSTGRES_USER` แทน
- `--single-transaction --exit-on-error`: ผิดพลาดตรงไหน = ไม่มีอะไรถูกเขียน (DB ยังว่าง) แก้แล้วรันซ้ำได้
- dump จาก pg_dump 18 ต้อง restore ด้วย pg_restore ≥ 18 — ใช้ตัวใน container (ไม่ใช่ของ host)
- ถ้าเผลอ start backend ก่อน restore: `$dc down` → ย้าย `OCRLAB_PGDATA_DIR` ไปชื่ออื่น (อย่าลบจนตรวจเสร็จ) → สร้างโฟลเดอร์ว่าง → เริ่มข้อ 4.2 ใหม่
- ไฟล์เอกสาร: วางที่ `OCRLAB_STORAGE_DIR/uploads` และตรวจด้วย `storage_manifest.py verify` (MIGRATION_RUNBOOK)

### 4.3 ใช้งานประจำ

```sh
$dc up -d --build                                  # อัปเดตโค้ด (build ใหม่)
$dc ps                                             # สถานะ
$dc logs -f --tail=200 backend                     # log
$dc restart backend                                # job ที่รันอยู่ทำต่อเองหลัง restart
$dc down                                           # หยุด — ข้อมูล DB/ไฟล์ไม่ถูกลบ (bind mount); ห้ามลบ pgdata
sh deploy/scripts/measure-latency.sh               # RTT ไป PostgreSQL และ Gateway (ไม่แสดง host/secret)
```

### 4.4 Backup และ restore

```sh
sh deploy/scripts/backup-db.sh /srv/ocrlab/backups              # pg_dump (custom, บีบอัด) + .sha256 + ตรวจว่าอ่านได้
sh deploy/scripts/backup-storage.sh /srv/ocrlab/storage /srv/ocrlab/backups
# cron ตัวอย่าง (ทุกวัน 02:30): 30 2 * * * cd /srv/ocrlab/app && sh deploy/scripts/backup-db.sh /srv/ocrlab/backups
```

backup-db.sh อ่านอย่างเดียว ไม่ต้องหยุดระบบ — restore ใช้ขั้นตอนข้อ 4.2 กับ pgdata ว่าง (ไม่ restore ทับ DB ที่มีข้อมูล)
ทดสอบ restore เป็นระยะ: `docker run -d --name ocrlab-restore-test -e POSTGRES_PASSWORD=<สุ่ม> postgres:18-alpine` แล้ว `docker exec -i ocrlab-restore-test pg_restore -U postgres -d postgres --no-owner --no-privileges --exit-on-error < <dump>` → เทียบจำนวนแถว → `docker rm -f ocrlab-restore-test`

การหยุด: backend มีเวลา 30 s (`stop_grace_period`) postgres 60 s (checkpoint ปิดอย่างสะอาด) — job ที่ถูกขัดจะทำต่อเองหลัง start (lease ≤ 90 s, สูงสุด 3 attempts)

## 5. Server ที่ดึง image จาก internet ไม่ได้

Build บนเครื่องที่ออกได้ แล้วนำ image เข้า:

```sh
OCRLAB_VERSION=<v> docker compose -f docker-compose.prod.yml build
docker pull nginx:1.29-alpine && docker pull postgres:18-alpine
docker save ocrlab-backend:<v> ocrlab-frontend:<v> nginx:1.29-alpine postgres:18-alpine | gzip > ocrlab-images-<v>.tar.gz
sha256sum ocrlab-images-<v>.tar.gz > ocrlab-images-<v>.tar.gz.sha256
# บน server
sha256sum -c ocrlab-images-<v>.tar.gz.sha256 && gunzip -c ocrlab-images-<v>.tar.gz | docker load
OCRLAB_VERSION=<v> docker compose -f docker-compose.prod.yml up -d --no-build
```

## 6. HTTPS / URL

IT เป็นผู้ทำ (reverse proxy กลาง + TLS): ให้ proxy กลางชี้มาที่ `OCRLAB_HTTP_BIND:OCRLAB_HTTP_PORT` ส่ง path `/iocrapp/...` ต่อมาตามเดิม (ห้ามตัด prefix), ส่ง `X-Forwarded-Proto: https`, รับ body ≥ 11 MB, timeout ≥ 660 s และไม่ buffer response ของ `/iocrapp/api/documents/*/run-pages`
ถ้าต้องให้ nginx ตัวนี้ทำ TLS เอง: ใช้ `deploy/nginx/ocrlab-tls.conf.example` แทน `ocrlab.conf` และเปิดบรรทัด mount cert / publish 443 ใน compose

## 7. สิ่งที่ไม่อยู่ใน image และ git

`.venv`, `node_modules`, `.next`, `__pycache__`, DB ทดสอบ, ข้อมูล UAT, `pgdata/`, ไฟล์ upload, log, `.env` จริง, `deploy/*.env`, API key, encryption key, dump/backup — กันด้วย `.dockerignore` และ `.gitignore`
**ห้ามนำ dump production เข้า repository หรือ image** — เก็บที่ `/srv/ocrlab/backups` (สิทธิ์เฉพาะผู้ดูแล)
