# OCRLab — Runbook ย้ายจาก Railway + Vercel + Neon ไป Server บริษัท

สถานะ: **ยังไม่ทำ cutover** เอกสารนี้คือขั้นตอนที่จะใช้เมื่อเจ้าของระบบอนุมัติ
ขอบเขต: ย้าย frontend (Vercel) + backend (Railway) + **ฐานข้อมูล (Neon → PostgreSQL 18 บน server เดียวกัน)** + ไฟล์เอกสาร (Railway volume) ไป server เดียว
คงเดิม: Model Gateway ภายนอก
Rollback: ROLLBACK_GUIDE.md — Railway, Vercel และ Neon ต้องคงอยู่ (ไม่ลบ ไม่แก้) จนกว่าจะปิดงานอย่างเป็นทางการ

## หลักที่ต้องเข้าใจก่อนเริ่ม

1. **เครือข่ายบริษัทต่อ Neon ไม่ได้** → server ใช้ PostgreSQL ของตัวเอง ข้อมูลย้ายด้วย dump/restore ครั้งเดียวตอน cutover หลัง cutover Neon และ server **ไม่ sync กัน**
2. **dump ที่มีอยู่ (2026-12-14, PostgreSQL 18.7, custom, 8,405,205 bytes, 16 ตาราง) ใช้ซ้อมเท่านั้น** ข้อมูลที่เกิดบน production หลังวันนั้นไม่อยู่ในไฟล์ → ตอน cutover ต้อง **dump ใหม่หลัง freeze** (ขั้น 11)
3. **PostgreSQL 18 ทั้งต้นทางและปลายทาง** dump จาก pg_dump 18 restore ด้วย pg_restore 18 ใน container (`postgres:18-alpine`) — **ห้ามนำโฟลเดอร์ข้อมูลของ PostgreSQL 17 (เช่นของ UAT) มาใช้กับ 18** และห้ามแตะ volume UAT ที่มีอยู่
4. **Restore ก่อน backend start ครั้งแรก** (backend สร้างตาราง/ข้อมูลเริ่มต้นเองตอน start)
5. **ห้ามทดสอบแบบเขียนกับ Neon production** — ระหว่างซ้อม server ใช้ DB ของตัวเองซึ่งแยกขาดจาก Neon อยู่แล้ว
6. **ห้ามสร้างไฟล์เอกสารที่หายไปขึ้นมาเอง** และห้ามลบระเบียนเพราะไฟล์หาย (เอกสาร 228 รายการก่อน release 2026-12-11 ไม่มีไฟล์ภาพบน production)
7. Secret (`MODEL_GATEWAY_API_KEY`, `EXTERNAL_OCR_ENCRYPTION_KEYS`) ใช้ **ค่าเดิม** ผ่านช่องทางที่อนุมัติ — encryption key ต้องตรงกับที่เข้ารหัส Provider ใน DB ที่ restore มา
8. dump production / ไฟล์เอกสาร / secret **ห้ามเข้า git, image, chat หรือ ticket**

## ขั้นตอน

| # | ขั้นตอน | ผู้ทำ | ยืนยันผ่านเมื่อ |
|---|---|---|---|
| 1 | IT เตรียม server (SERVER_REQUIREMENTS.md): Docker + Compose, disk ≥ 30 GB, ขาออก HTTPS ไป Gateway, port บน host | IT | `docker compose version`; `sh deploy/scripts/measure-latency.sh` (หลังขั้น 7) เห็น Gateway |
| 2 | IT กำหนด URL + DNS + reverse proxy กลาง + HTTPS + การควบคุมการเข้าถึง | IT | URL เปิดได้จากเครือข่ายผู้ใช้ |
| 3 | `git clone` → `git checkout <SHA ที่อนุมัติ>` ที่ `/srv/ocrlab/app` (หรือนำ image เข้าแบบ offline: DEPLOYMENT_GUIDE ข้อ 5) | ผู้ดูแล | `git rev-parse HEAD` ตรง |
| 4 | สร้าง `/srv/ocrlab/{pgdata,storage/uploads,backups}` (pgdata **ว่าง**) | ผู้ดูแล | `ls -A /srv/ocrlab/pgdata` ว่าง |
| 5 | สร้าง `deploy/postgres.env` และ `deploy/production.env` จากแม่แบบ (`chmod 600`) ใส่ secret ผ่านช่องทางที่อนุมัติ | เจ้าของระบบ | `git status` ไม่แสดงไฟล์ทั้งสอง |
| 6 | `.env` ของ compose: `OCRLAB_PGDATA_DIR=/srv/ocrlab/pgdata`, `OCRLAB_STORAGE_DIR=/srv/ocrlab/storage`, `OCRLAB_HTTP_BIND/PORT` (ตาม IT), `OCRLAB_VERSION=<SHA>` | ผู้ดูแล | `docker compose -f docker-compose.prod.yml config --quiet` |
| 7 | **ซ้อม restore** ด้วย dump ที่มีอยู่ ตาม DEPLOYMENT_GUIDE ข้อ 4.2 (postgres ก่อน → pg_restore → ที่เหลือ) | ผู้ดูแล | จำนวนแถวทั้ง 16 ตารางตรงกับต้นทาง (SQL ด้านล่าง); `alembic_version` = ของ main |
| 8 | วางไฟล์เอกสาร (ข้อ "การย้ายไฟล์") + `storage_manifest.py verify` | เจ้าของ + ผู้ดูแล | `missing 0; changed 0` |
| 9 | Smoke + ทดสอบใช้งาน: `verify.sh`, upload ภาพ/PDF, ROI, รัน OCR งานเล็ก (วัดเวลาต่อ Field), GT, Evaluation, History, Excel, Error Analysis, Calibration, Provider settings (ถอดรหัสได้), `restart backend` ระหว่าง job แล้ว job ทำต่อจนครบ, `down`/`up` ข้อมูลยังอยู่, `backup-db.sh` | ผู้ทดสอบ | ทุกข้อผ่าน (บันทึกผล) |
| 10 | **ขออนุมัติ cutover** + ประกาศช่วงหยุดรับงาน | เจ้าของระบบ | อนุมัติเป็นลายลักษณ์อักษร |
| 11 | **Freeze + drain + dump ใหม่**: ผู้ใช้หยุด upload/OCR → ตรวจไม่มี job ค้างบน Neon (SQL อ่านอย่างเดียว) → ตั้ง `OCR_JOBS_ENABLED=false` บน Railway → เจ้าของ export dump ใหม่ (`pg_dump -Fc` 18.x แบบเดิม) + SHA-256 | เจ้าของระบบ | queued = running = 0; `pg_restore -l` ของไฟล์ใหม่อ่านได้ |
| 12 | บน server: `$dc down` → ย้าย pgdata ที่ซ้อมไปชื่ออื่น (เก็บไว้จนจบงาน) → pgdata ว่างใหม่ → restore dump ใหม่ตามข้อ 4.2 → sync ไฟล์ที่ upload หลังซ้อม + verify manifest | ผู้ดูแล | จำนวนแถวตรงกับ Neon ณ เวลา freeze; manifest ผ่าน |
| 13 | `$dc up -d` (`OCR_JOBS_ENABLED=true`, `CORS_ORIGINS=https://<URL>`) → `verify.sh https://<URL>` → เปิด History/Matrix/case เดิม | ผู้ทดสอบ | ผ่าน |
| 14 | IT เปลี่ยนทางเข้าผู้ใช้ไป URL ใหม่ (Railway/Vercel ยังเปิดแต่ Railway ปิด job แล้ว — แจ้งผู้ใช้อย่าใช้ URL เดิม) | IT + เจ้าของ | ผู้ใช้เข้าได้ |
| 15 | เฝ้าระวัง 24–72 ชม.: `docker stats`, logs, disk; ตั้ง cron `backup-db.sh` + `backup-storage.sh` รายวัน | ผู้ดูแล | ไม่มี error ใหม่; backup แรกตรวจ `sha256sum -c` ผ่าน |

### SQL ตรวจ (อ่านอย่างเดียว)

job ค้าง (บน Neon ก่อน freeze และบน server):
```sql
SELECT status, count(*) FROM ocr_jobs WHERE status IN ('queued','running') GROUP BY status;
```
เทียบจำนวนแถวต้นทาง/ปลายทาง (รันทั้งสองฝั่ง ผลต้องเท่ากัน):
```sql
SELECT 'documents', count(*) FROM documents UNION ALL SELECT 'test_cases', count(*) FROM test_cases
UNION ALL SELECT 'pipeline_runs', count(*) FROM pipeline_runs UNION ALL SELECT 'ocr_fields', count(*) FROM ocr_fields
UNION ALL SELECT 'ocr_jobs', count(*) FROM ocr_jobs UNION ALL SELECT 'global_fields', count(*) FROM global_fields;
```

## การย้ายไฟล์เอกสาร (Storage Migration Manifest)

| แหล่ง | สถานะ | การจัดการ |
|---|---|---|
| Railway volume `c4bb6892-…` ที่ `/app/storage/uploads` | ~55.6 MB (2026-12-11) | คัดลอกทั้งหมด + manifest SHA-256 **ห้ามลบต้นทาง** |
| `ocrlab-audit/prod-backup/restore` (เครื่องผู้พัฒนา, private) | ไฟล์ต้นฉบับ production 21 ไฟล์ ตรวจ hash แล้ว | ต้องให้เจ้าของอนุมัติก่อนนำขึ้น; วางตาม storage_key เดิมเท่านั้น |
| เอกสารที่เหลือ (~205+ รายการ) | ไม่มีไฟล์ต้นฉบับ | **ไม่สร้างขึ้นใหม่** ระเบียน OCR/GT/คะแนนยังครบ หน้าเว็บแสดงว่าภาพไม่พร้อม |
| `.preview-cache/` | cache สร้างใหม่ได้ | ไม่ต้องคัดลอก |
| ข้อมูล local / UAT | — | **ห้ามนำขึ้น** |

วิธีดึงไฟล์จาก Railway (ต้องได้รับอนุมัติ): (1) SSH key ชั่วคราว → `railway ssh` → `tar -C /app/storage -czf - uploads` → ลบ key หรือ (2) เจ้าของดาวน์โหลดผ่าน Railway dashboard
ทุกวิธี: `python3 deploy/scripts/storage_manifest.py create <ต้นทาง> manifest.json` แล้ว verify ที่ปลายทาง

## หลัง cutover

- Railway: คง service (`OCR_JOBS_ENABLED=false`) ห้ามลบ volume · Vercel: คง deployment เดิม · Neon: ไม่แก้ ไม่ลบ (เป็นสำเนา ณ เวลา freeze)
- ไม่รัน alembic downgrade — เวอร์ชันนี้ไม่มี migration ใหม่ (schema เท่ากับ main `4288f5f`)
- ข้อมูลใหม่หลัง cutover อยู่บน server เท่านั้น → backup รายวันคือสิ่งเดียวที่ป้องกันการสูญหาย
