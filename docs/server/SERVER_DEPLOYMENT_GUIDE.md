# OCRLab — คู่มือติดตั้งบน Server บริษัท (Docker Compose)

ใช้คู่กับ: SERVER_REQUIREMENTS.md (สเปก), PORT_AND_NETWORK_CONFIGURATION.md (port/firewall), MIGRATION_RUNBOOK.md (ลำดับ cutover), ROLLBACK_GUIDE.md

## 1. ส่วนประกอบ

| service | image | หน้าที่ | port | หน่วยความจำ (limit เริ่มต้น) |
|---|---|---|---|---|
| `proxy` | `nginx:1.29-alpine` | same-origin: `/` → frontend, `/api/` → backend, TLS (ถ้าใช้) | publish เฉพาะตัวนี้ | 128 MiB |
| `frontend` | `ocrlab-frontend:<version>` (build จาก `frontend/Dockerfile`, Next.js standalone, `node server.js`) | หน้าเว็บ | 3000 ภายใน | 512 MiB |
| `backend` | `ocrlab-backend:<version>` (build จาก `backend/Dockerfile`, uvicorn 1 process, user uid 10001) | API + OCR job consumer + เก็บไฟล์ | 8000 ภายใน | 1 GiB, 2 CPU |

ไม่มี DB ในเครื่อง — ใช้ Neon เดิมผ่าน `DATABASE_URL`; ไม่ใช้ `next dev`; ไม่มี GPU

## 2. โครงสร้างโฟลเดอร์บน server (แนะนำ)

```
/srv/ocrlab/
  app/                 ← git checkout (ไม่มี secret)
    docker-compose.prod.yml
    .env               ← ค่าไม่ลับของ compose (ไม่ commit)
    deploy/production.env  ← secret ของ backend, chmod 600 (ไม่ commit; .gitignore กันไว้)
  storage/uploads/     ← ไฟล์เอกสาร (bind mount → /app/storage ใน backend)
  backups/             ← ผล backup-storage.sh
  certs/               ← fullchain.pem, privkey.pem (ถ้า nginx ทำ TLS)
```

## 3. ตัวแปร

`/srv/ocrlab/app/.env` (อ่านโดย docker compose, ไม่ลับ):

| ชื่อ | ค่าเริ่มต้น | ความหมาย |
|---|---|---|
| `OCRLAB_STORAGE_DIR` | `./storage` | โฟลเดอร์เก็บไฟล์ (แนะนำ `/srv/ocrlab/storage`) |
| `OCRLAB_HTTP_BIND` | `127.0.0.1` | IP ที่ proxy ฟัง |
| `OCRLAB_HTTP_PORT` | `8080` | port HTTP ของ proxy |
| `OCRLAB_VERSION` | `local` | tag ของ image (แนะนำ git SHA) |
| `OCRLAB_BACKEND_MEMORY` / `OCRLAB_BACKEND_CPUS` | `1g` / `2` | ขีดจำกัด backend |
| `OCRLAB_FRONTEND_MEMORY` | `512m` | ขีดจำกัด frontend |
| `OCRLAB_CERT_DIR` | — | โฟลเดอร์ cert (เมื่อเปิด HTTPS) |

`deploy/production.env` (ชื่อเท่านั้น ค่าอยู่ที่เจ้าของระบบ — แม่แบบ `deploy/production.env.example`):

- Secret: `DATABASE_URL`, `MODEL_GATEWAY_API_KEY`, `EXTERNAL_OCR_ENCRYPTION_KEYS`
- Gateway: `MODEL_GATEWAY_BASE_URL`, `MODEL_GATEWAY_SERVICE_PREFIXES`, `MODEL_GATEWAY_TIMEOUT_SECONDS`, `HUTCH_CROP_ENDPOINT`, `HUTCH_CROP_ENGINE`, `HUTCH_FULL_ENDPOINT`, `MINT_OCR_ENDPOINT`, `MINT_OCR_ENGINE`
- Web: `CORS_ORIGINS`, `PDF_RENDER_DPI`
- Job: `OCR_JOBS_ENABLED`, `OCR_JOB_QUEUE`
- กำหนดใน compose แล้ว (ไม่ต้องใส่): `STORAGE_MODE=local`, `STORAGE_PATH=/app/storage/uploads`
- ไม่ต้องย้ายจาก Railway: `PORT`, `NEXT_PUBLIC_API_BASE_URL` (ค่าเก่าบน Railway ไม่ได้ใช้), `MAX_UPLOAD_MB`, `MAX_IMAGE_PIXELS`, `MAX_IMAGE_DIMENSION`, `MAX_PDF_PAGES`, `MODEL_GATEWAY_MAX_RESPONSE_MB` — โค้ดบังคับเพดาน (10 MiB, 2 MP, 8000 px, 20 หน้า, 8 MB) อยู่แล้ว ถ้าจะใส่ให้ใช้ค่าเดิมจาก Railway

## 4. คำสั่ง

```sh
cd /srv/ocrlab/app

# เริ่ม / อัปเดต (build ใหม่จากโค้ดปัจจุบัน)
docker compose -f docker-compose.prod.yml up -d --build

# สถานะ (รอทุกตัว healthy; backend ใช้เวลาเริ่ม ~5–60 วินาที ขึ้นกับ DB)
docker compose -f docker-compose.prod.yml ps

# ตรวจแบบอ่านอย่างเดียว
sh deploy/scripts/verify.sh http://127.0.0.1:8080

# log
docker compose -f docker-compose.prod.yml logs -f --tail=200 backend

# หยุด (ไฟล์และ DB ไม่ถูกลบ; ห้ามใช้ down -v)
docker compose -f docker-compose.prod.yml down

# restart เฉพาะ backend (job ที่รันอยู่จะถูกรับต่อเมื่อ lease หมด ≤ 90 s)
docker compose -f docker-compose.prod.yml restart backend

# backup ไฟล์เอกสาร (อ่าน storage อย่างเดียว)
sh deploy/scripts/backup-storage.sh /srv/ocrlab/storage /srv/ocrlab/backups
```

การหยุด backend: compose ส่ง SIGTERM และรอ 30 วินาที (`stop_grace_period`) งาน OCR ที่ค้างจะถูก consumer รับต่อหลัง lease หมด (สูงสุด 3 attempts) — ก่อน maintenance ที่ตั้งใจ ให้ drain ตาม runbook

## 5. Server ที่ออก internet ไม่ได้

Build บนเครื่องที่ออกได้ แล้วนำ image เข้า:

```sh
docker compose -f docker-compose.prod.yml build
docker save ocrlab-backend:<v> ocrlab-frontend:<v> nginx:1.29-alpine | gzip > ocrlab-images-<v>.tar.gz
# บน server
gunzip -c ocrlab-images-<v>.tar.gz | docker load
OCRLAB_VERSION=<v> docker compose -f docker-compose.prod.yml up -d --no-build
```

## 6. HTTPS

ทางเลือก 1 — proxy/load balancer ของบริษัททำ TLS: คง `OCRLAB_HTTP_BIND` เป็น IP ภายในที่ proxy บริษัทเข้าถึง ให้ proxy บริษัทส่ง `X-Forwarded-Proto: https`, body ≥ 11 MB, timeout ≥ 660 s และไม่ buffer response ของ `/api/test-cases/*/run-pages`

ทางเลือก 2 — nginx ตัวนี้ทำ TLS: คัดลอก `deploy/nginx/ocrlab-tls.conf.example` ไปใช้แทน `ocrlab.conf` (แก้ path ใน compose), เปิดบรรทัด mount cert และ publish 443 ใน `docker-compose.prod.yml`

## 7. สิ่งที่ไม่อยู่ใน image และ git

`.venv`, `node_modules`, `.next`, `__pycache__`, DB ทดสอบ, ข้อมูล UAT, ไฟล์ upload, log, `.env` จริง, API key, encryption key, backup — ถูกกันด้วย `backend/.dockerignore`, `frontend/.dockerignore` และ `.gitignore` (`deploy/*.env`, `storage/`)
ตรวจซ้ำได้: `docker run --rm --entrypoint sh ocrlab-backend:<v> -c 'ls -a /app; ls /app/storage/uploads | wc -l'`
