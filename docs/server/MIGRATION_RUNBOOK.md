# OCRLab — Runbook ย้ายจาก Railway + Vercel ไป Server บริษัท

สถานะ: **ยังไม่ทำ cutover** เอกสารนี้คือขั้นตอนที่จะใช้เมื่อเจ้าของระบบอนุมัติ
ขอบเขต: ย้าย frontend (Vercel) + backend (Railway) + ไฟล์เอกสาร (Railway volume) ไป server เดียว
คงเดิม: Neon PostgreSQL (DB เดิม ไม่ย้าย ไม่แก้ schema), Model Gateway
Rollback: ดู ROLLBACK_GUIDE.md — Railway และ Vercel ต้องคงอยู่จนกว่าจะปิดงานอย่างเป็นทางการ

## หลักที่ต้องเข้าใจก่อนเริ่ม

1. **DB ใช้ร่วมกัน แต่ไฟล์อยู่แยกเครื่อง** ระเบียนเอกสารอยู่ใน Neon แต่ไฟล์ภาพ/PDF อยู่บน disk ของเครื่องที่รับ upload ถ้า Railway และ server รับ upload พร้อมกัน ไฟล์จะกระจายสองที่ และ job ที่เครื่องหนึ่งรับไปอาจหาไฟล์ที่อีกเครื่องเก็บไม่เจอ
   → ช่วงใดช่วงหนึ่ง **ให้มีเครื่องเดียวที่รับ upload และรัน OCR job** กับ Neon production
2. **Job consumer ต้องมีตัวเดียว** worker ใช้ advisory lock + lease (90 s) + `FOR UPDATE SKIP LOCKED` จึงไม่รัน job ซ้ำพร้อมกัน แต่ job อาจถูกเครื่องที่ไม่มีไฟล์หยิบไป ปิด consumer ฝั่งที่ไม่ใช้ด้วย `OCR_JOBS_ENABLED=false`
3. **ห้ามใช้ DB production ทดสอบแบบเขียน** ก่อน cutover ให้ทดสอบ server ด้วย Neon branch (สำเนาแยก) หรือ DB ทดสอบ — ต้องได้รับอนุมัติก่อนสร้าง branch
4. **ห้ามสร้างไฟล์เอกสารที่หายไปขึ้นมาเอง** และห้ามลบระเบียนเพราะไฟล์หาย (ปัจจุบันเอกสาร 228 รายการก่อน release 2026-12-11 ไม่มีไฟล์ภาพบน production)
5. Secret (DATABASE_URL, MODEL_GATEWAY_API_KEY, EXTERNAL_OCR_ENCRYPTION_KEYS) ย้ายผ่านช่องทางที่อนุมัติเท่านั้น ใช้ **ค่าเดิม** ห้ามสร้างค่าใหม่ — ถ้า encryption key ไม่ตรง Provider ที่บันทึกไว้จะถอดรหัสไม่ได้

## ความเสี่ยงหลักที่ต้องวัดก่อนตัดสินใจ (go / no-go)

**ระยะทางจาก server ไป Neon (สิงคโปร์)** — OCR job ทำ DB round trip แบบ synchronous ~17 ครั้งต่อ unit ที่ RTT 40 ms (ใกล้ค่าที่วัดจากไทย 36–43 ms) job 80×5 ช้าลงจาก 251 s เป็น 743 s ในการทดลอง (mock gateway) ขณะที่ใกล้ Model Gateway ขึ้นอาจชดเชยได้บางส่วน
ก่อน cutover ให้วัดบน server จริง (ขั้น 1 และ 9) แล้วเทียบเวลา/Field กับ production (p50 รวม 3.3 s/Field) ถ้าช้ากว่าที่เจ้าของรับได้ ทางเลือกคือ (ก) ทำงานลด round trip ของ job ก่อน (ดู PERFORMANCE_AUDIT ข้อ 6.3) หรือ (ข) คง backend ไว้ใกล้ Neon

## ขั้นตอน

| # | ขั้นตอน | ผู้ทำ | ยืนยันผ่านเมื่อ |
|---|---|---|---|
| 1 | IT จัดเตรียม server ตาม SERVER_REQUIREMENTS.md (Docker Engine + Compose v2, disk, firewall ขาออก Neon:5432 / Gateway:443) | IT | `docker compose version` ≥ 2.20; ทดสอบ `openssl s_client -connect <neon-host>:5432 -starttls postgres` และ `curl -I https://websolution.cdgs.co.th`; **บันทึก RTT ไป Neon และ Gateway** (เช่น `curl -o /dev/null -s -w '%{time_connect}\n' https://<neon-host>:5432` หรือ `tcptraceroute`) |
| 2 | IT กำหนดชื่อโดเมน + TLS certificate (หรือ proxy บริษัทที่ทำ TLS ให้) | IT | cert ตรงชื่อ, chain ครบ |
| 3 | ดึงโค้ด: `git clone` แล้ว `git checkout <tag/SHA ที่อนุมัติ>` ไปไว้ที่ `/srv/ocrlab/app` | ผู้ดูแล | `git rev-parse HEAD` ตรงกับที่อนุมัติ |
| 4 | สร้าง `/srv/ocrlab/storage/uploads` (เจ้าของ uid 10001 หรือปล่อยให้ entrypoint chown) และ `/srv/ocrlab/backups` | ผู้ดูแล | `df -h /srv/ocrlab` มีที่ว่างพอ |
| 5 | สร้าง `deploy/production.env` จาก `deploy/production.env.example` (`chmod 600`) ใส่ secret ผ่านช่องทางที่อนุมัติ; **ช่วงทดสอบ** ให้ `DATABASE_URL` ชี้ Neon branch/DB ทดสอบ | เจ้าของระบบ | ไฟล์ไม่อยู่ใน git (`git status` ไม่แสดง) |
| 6 | ตั้ง `.env` ของ compose (ค่าไม่ลับ): `OCRLAB_STORAGE_DIR=/srv/ocrlab/storage`, `OCRLAB_HTTP_BIND`, `OCRLAB_HTTP_PORT`, `OCRLAB_VERSION=<SHA>` | ผู้ดูแล | |
| 7 | Build + start: `docker compose -f docker-compose.prod.yml up -d --build` | ผู้ดูแล | `docker compose -f docker-compose.prod.yml ps` ทุก service `healthy` |
| 8 | Smoke test: `sh deploy/scripts/verify.sh http://127.0.0.1:8080` (อ่านอย่างเดียว) | ผู้ดูแล | `All checks passed` |
| 9 | ทดสอบใช้งานจริงบน DB ทดสอบ (วัดเวลา OCR ต่อ Field เทียบ production ด้วย): upload ภาพ + PDF, วาด ROI, เลือก Pipeline, รัน OCR (งานเล็ก), GT, Evaluation, History, Excel Preview/Export, Error Analysis, Calibration, Provider settings, restart container แล้วข้อมูล/ไฟล์ยังอยู่ | ผู้ทดสอบ | ทุกข้อผ่าน (บันทึกผล) |
| 10 | **ขออนุมัติ cutover** + ประกาศช่วงหยุดรับงาน (maintenance window) | เจ้าของระบบ | อนุมัติเป็นลายลักษณ์อักษร |
| 11 | **Freeze + drain**: แจ้งผู้ใช้หยุด upload/รัน OCR; ตรวจว่าไม่มี job ค้าง (SQL อ่านอย่างเดียว ด้านล่าง) จนเป็น 0; จากนั้นตั้ง `OCR_JOBS_ENABLED=false` บน Railway | เจ้าของระบบ | queued = running = 0 |
| 12 | **คัดลอกไฟล์จาก Railway volume** (วิธีที่อนุมัติ ดู "การย้ายไฟล์") → สร้าง manifest ฝั่งต้นทาง → วางที่ `/srv/ocrlab/storage/uploads` → `storage_manifest.py verify` | เจ้าของระบบ + ผู้ดูแล | `missing 0; changed 0` |
| 13 | เปลี่ยน `deploy/production.env` ให้ `DATABASE_URL` = Neon production (ค่าเดิมจาก Railway), `OCR_JOBS_ENABLED=true`, `OCR_JOB_QUEUE=` ว่าง, `CORS_ORIGINS=https://<โดเมนใหม่>` แล้ว `docker compose -f docker-compose.prod.yml up -d` | เจ้าของระบบ | backend `healthy` (เวอร์ชันนี้ไม่มี migration ใหม่ เทียบกับ main `4288f5f`) |
| 14 | ตรวจบน production DB แบบอ่านอย่างเดียว: `verify.sh https://<โดเมนใหม่>`, เปิด History/Matrix/Test case เดิม, ภาพเอกสารที่คัดลอกมาแสดงได้; รัน OCR งานเล็ก 1 งาน (synthetic) ถ้าเจ้าของอนุญาต | ผู้ทดสอบ | ผ่าน |
| 15 | เปลี่ยนทางเข้าผู้ใช้: DNS / ลิงก์ที่แจ้งผู้ใช้ไปที่โดเมนใหม่ (Railway + Vercel ยังเปิดอยู่ แต่ Railway ปิด job แล้ว) | IT + เจ้าของ | ผู้ใช้เข้าได้ |
| 16 | เฝ้าระวัง 24–72 ชม.: `docker stats`, `docker compose logs`, disk, `/healthz`; ตั้ง backup ไฟล์รายวัน (`backup-storage.sh`); เก็บ Railway/Vercel ไว้สำหรับ rollback จนเจ้าของสั่งปิด | ผู้ดูแล | ไม่มี error ใหม่ |

### SQL ตรวจ job ค้าง (อ่านอย่างเดียว)

```sql
SELECT status, count(*) FROM ocr_jobs WHERE status IN ('queued','running') GROUP BY status;
SELECT id, status, lease_owner, lease_expires_at, heartbeat_at FROM ocr_jobs
 WHERE status IN ('queued','running') ORDER BY created_at;
```

job ที่กำลังรันจะจบเองหรือถูกยกเลิกโดยผู้ใช้; ถ้า Railway ถูกหยุดกลาง job lease จะหมดใน 90 วินาทีแล้วเครื่องที่เปิด consumer จะรับไปทำต่อ (สูงสุด 3 attempts) — ดังนั้นต้อง drain ก่อนปิด consumer ของ Railway และก่อนเปิดของ server

## การย้ายไฟล์เอกสาร (Storage Migration Manifest)

| แหล่ง | สถานะ | การจัดการ |
|---|---|---|
| Railway volume `c4bb6892-…` ที่ `/app/storage/uploads` | ~55.6 MB (วัดเมื่อ 2026-12-11 หลัง release) — ไฟล์ที่ upload หลัง 2026-12-11 | คัดลอกทั้งหมด + manifest SHA-256 **ห้ามลบต้นทาง** |
| `ocrlab-audit/prod-backup/restore` (เครื่องผู้พัฒนา, private) | ไฟล์ต้นฉบับ production 21 ไฟล์ ตรวจ hash แล้ว (3 ไฟล์ที่ยังอยู่ + 18 ที่กู้คืนได้) | ไม่ใช่ข้อมูล UAT แต่ต้องให้เจ้าของอนุมัติก่อนนำขึ้น; วางตาม storage_key เดิมเท่านั้น |
| เอกสารที่เหลือ (~205+ รายการ) | ไม่มีไฟล์ต้นฉบับ | **ไม่สร้างขึ้นใหม่** ระเบียน OCR/GT/คะแนนยังครบ หน้าเว็บแสดงว่าภาพไม่พร้อม |
| `.preview-cache/` | cache สร้างใหม่ได้ | ไม่ต้องคัดลอก |
| ข้อมูล local / UAT | — | **ห้ามนำขึ้น** |

วิธีดึงไฟล์จาก Railway (เลือกหนึ่ง — ต้องได้รับอนุมัติ เพราะ `railway volume files` / `railway ssh` ต้องลงทะเบียน SSH key ซึ่งเจ้าของเคยปฏิเสธเมื่อ 2026-12-11):
1. ลงทะเบียน SSH key ชั่วคราว → `railway ssh` เข้า service → `tar -C /app/storage -czf - uploads` ส่งออกมา → ลบ key หลังเสร็จ
2. ให้เจ้าของดาวน์โหลดผ่าน Railway dashboard แล้วส่งผ่านช่องทางที่อนุมัติ

ทุกวิธีให้สร้าง manifest ด้วย `python3 deploy/scripts/storage_manifest.py create <ต้นทาง> manifest.json` และ verify ที่ปลายทาง ถ้ารัน Python บน Railway ไม่ได้ ให้ใช้ `sha256sum` ทุกไฟล์ฝั่งต้นทางแทน

## หลัง cutover

- Railway: คง service ไว้ (`OCR_JOBS_ENABLED=false`) ห้ามลบ volume; Vercel: คง production deployment เดิม
- ไม่รัน alembic downgrade ใดๆ — เวอร์ชันนี้ไม่มี migration ใหม่ (schema เท่ากับ main `4288f5f`)
- ถ้าต้องกลับ ดู ROLLBACK_GUIDE.md — ไฟล์ที่ upload บน server หลัง cutover ต้องคัดลอกกลับ Railway ด้วย
