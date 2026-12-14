# OCRLab — Rollback Guide (Server บริษัท → Railway + Vercel + Neon)

หลัก: ระหว่างและหลัง cutover **อย่าลบ** Railway service, Railway volume, Vercel project หรือ deployment เดิม จนกว่าเจ้าของระบบจะสั่งปิดเป็นทางการ
**DB ไม่ได้ใช้ร่วมกันแล้ว**: server ใช้ PostgreSQL 18 ของตัวเอง (restore จาก dump ณ เวลา freeze) ส่วน Railway ยังชี้ Neon ซึ่งค้างอยู่ที่เวลา freeze — ข้อมูลที่สร้างบน server หลัง cutover **ไม่อยู่ใน Neon**
เวอร์ชันนี้ไม่มี migration ใหม่ จึง **ไม่ต้อง rollback schema**

## จุดอ้างอิงปัจจุบัน (ก่อนย้าย, 2026-12-11)

| ส่วน | เวอร์ชัน |
|---|---|
| main | `4288f5f8d87a93573893e7093d0aee6d139b6210` |
| Railway deployment | `b00ada9d-4c8c-43fd-9eba-160d08016b9d` (volume `c4bb6892-…` ที่ `/app/storage`) |
| Vercel production | `dpl_C5FmmPaQmz7s7z6NBj2uF7aqWVQT` |
| Rollback ก่อน release 2026-12-11 | Vercel `dpl_GpG4GpXFehzh1vsZVre5FsBabkby`, Railway redeploy `39e3298` |

## กรณี A — ยังไม่ได้เปลี่ยนทางเข้าผู้ใช้ (ขั้นตอน 1–13 ของ runbook)

1. `docker compose -f docker-compose.prod.yml down` บน server (pgdata และ storage เป็น bind mount ไม่ถูกลบ) — Neon ไม่ถูกแตะระหว่างซ้อม จึงไม่มีอะไรต้องคืน
2. บน Railway ตั้ง `OCR_JOBS_ENABLED` กลับเป็นค่าเดิม (ลบตัวแปร หรือ `true`) — Railway จะ redeploy จาก main
3. ประกาศยกเลิก maintenance — ผู้ใช้ใช้ URL เดิมตามปกติ

## กรณี B — เปลี่ยนทางเข้าแล้ว และมีการใช้งานบน server

1. ประกาศ freeze อีกครั้ง; drain job บน server ให้ queued = running = 0 (SQL ใน MIGRATION_RUNBOOK.md)
2. ตั้ง `OCR_JOBS_ENABLED=false` ใน `deploy/production.env` แล้ว `docker compose -f docker-compose.prod.yml up -d backend`
3. **ข้อมูลใน DB**: `sh deploy/scripts/backup-db.sh /srv/ocrlab/backups` เก็บสถานะ server ไว้ก่อน แล้วเลือกกับเจ้าของระบบ:
   - (ก) ยอมรับว่างานที่ทำบน server หลัง cutover จะไม่อยู่บน Railway/Neon (เก็บ dump ไว้ตรวจย้อนหลัง) หรือ
   - (ข) นำข้อมูลกลับ Neon — **ต้องได้รับอนุมัติแยก** (เขียน production DB) และต้องวางแผนเฉพาะ (restore dump ทับ Neon จะลบงานที่ทำบน Railway หลัง freeze ถ้ามี) ห้ามทำโดยไม่มีแผนที่อนุมัติ
4. หาไฟล์ที่ upload บน server หลัง cutover:
   `python3 deploy/scripts/storage_manifest.py verify /srv/ocrlab/storage/uploads <manifest ตอน cutover>` → บรรทัด `NEW` คือไฟล์ใหม่
5. ถ้าเลือก (ข): คัดลอกไฟล์ `NEW` กลับ Railway volume (วิธีที่อนุมัติ) และ verify hash
6. บน Railway เปิด `OCR_JOBS_ENABLED=true` (หรือลบตัวแปร); ยืนยัน `https://<railway-domain>/api/health` = ok
7. เปลี่ยน DNS / ลิงก์ผู้ใช้กลับไป Vercel; Vercel production ยังชี้ backend Railway เดิม (`NEXT_PUBLIC_API_BASE_URL` ไม่ได้ถูกแก้)
8. `docker compose -f docker-compose.prod.yml down` บน server; เก็บ pgdata + storage + dump + log ไว้ตรวจสอบ

## กรณี C — ต้องการกลับเวอร์ชันโค้ดบน server (ไม่ย้ายกลับ Railway)

1. `git checkout <SHA ก่อนหน้า>` ใน `/srv/ocrlab/app`
2. `sh deploy/scripts/backup-db.sh /srv/ocrlab/backups` แล้ว `OCRLAB_VERSION=<SHA ก่อนหน้า> docker compose -f docker-compose.prod.yml up -d --build`
   (หรือ tag image เดิมไว้ก่อน deploy: `docker image tag ocrlab-backend:<SHA> ocrlab-backend:previous` แล้วใช้ `OCRLAB_VERSION=previous` โดยไม่ build)
3. ห้าม rollback ไปเวอร์ชันที่ schema เก่ากว่าที่ DB อยู่ ถ้ามี migration ใหม่ในอนาคต ให้ดูเอกสาร rollback ของ release นั้น (เช่น `docs/rollback-v3.md`)

## สิ่งที่ห้ามทำระหว่าง rollback

- ห้ามลบระเบียนใน Neon หรือแก้คะแนน/GT เพื่อ "ให้ตรงกัน"; ห้าม restore dump ทับ Neon โดยไม่มีแผนที่อนุมัติ
- ห้ามลบ/ล้าง `pgdata` ของ server จนกว่าจะมี dump ที่ตรวจ `sha256sum -c` และ restore ทดสอบผ่านแล้ว
- ห้ามให้ผู้ใช้ทำงานทั้งสองฝั่งพร้อมกัน (DB แยกกัน งานจะแตกเป็นสองชุดที่รวมกันไม่ได้)
- ห้ามลบไฟล์บน server หรือ Railway volume จนกว่าจะ verify manifest ครบ
