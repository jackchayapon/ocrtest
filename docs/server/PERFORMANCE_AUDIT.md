# OCRLab — Performance Audit

วันที่ 2026-12-14 · โค้ดฐาน main `4288f5f` · branch `feature/server-migration-readiness`
วิธีการ: วัด production แบบอ่านอย่างเดียว (Playwright trace + timing ที่บันทึกไว้ใน DB) และทดลองหนักบนเครื่อง local ด้วย DB แยก (PostgreSQL 127.0.0.1:54329, ฐาน `perf_*`) ที่สร้างข้อมูลสังเคราะห์รูปร่างเหมือน production ไม่ได้ทดสอบหนัก/เขียนบน Neon production และไม่ได้แก้ index/schema/ระเบียนของ production

ตัวเลขก่อน/หลังทั้งหมดอยู่ใน PERFORMANCE_BENCHMARK.md

## 1. ข้อมูลรูปร่าง production (อ่านอย่างเดียว)

253 test case; Fields ต่อ case p50 12 / p90 35 / max 50; run ต่อ case p50 3; GT เอกสาร p50 841 ตัวอักษร, GT ต่อ Field p50 32; PDF 172 ไฟล์; run สำเร็จ 828 / error 128

ฐานทดสอบ local `perf_base`: 252 case, 1,483 run, 28,298 OCR field, 252 เอกสาร (76 MB) — สร้างผ่าน API จริง + mock gateway ไม่มีข้อมูล UAT หรือ production

## 2. สิ่งที่พบบน production (warm, จากเครื่องในไทย)

| จุด | วัดได้ | สาเหตุหลัก |
|---|---|---|
| Railway sleep (`sleepApplication=true`) | คำขอแรกหลังพัก 6.9 s | แผน Free ของ Railway — **หายไปเมื่อย้ายมา server** |
| Matrix (`/api/analytics/summary?dashboard=true`) | TTFB 3.0–3.2 s | CPU ฝั่ง Python (ดูข้อ 3) |
| เปิด test case (`/api/test-cases/<id>`) | TTFB 1.34 s, 947,750 B (gzip ~75 KB) | คำนวณ compare + JSON ขนาดใหญ่ |
| ผล job (`/api/ocr-jobs/<id>/results`) | 1.1 s | |
| หน้า Dataset | 52 คำขอ, เสร็จ 11.8 s (crop 50 ภาพ ทีละภาพ ~230 ms/ภาพ) | ภาพ crop ของ PDF render หน้าใหม่ทุกครั้ง + RTT ไป Railway |
| Health | 150–210 ms | RTT ไทย↔สิงคโปร์ |
| OCR ต่อ Field (198 run ที่บันทึก) | inference ที่ Gateway p50 1.33 s; รวมต่อ Field p50 3.3 s | ~2 s ต่อ Field อยู่นอก inference: ระยะทาง Railway(สิงคโปร์)↔Gateway(ไทย), ขนาด response, คิว |

RTT ที่วัด (TCP connect, min/median): Neon 35.9/42.8 ms, Model Gateway 6.0/6.8 ms, Railway 36.6/40.6 ms, Vercel 11.2/12.2 ms

## 3. Bottleneck ที่วัดได้ (เรียงตามผลกระทบ)

1. **Error Analysis (`/api/analytics/errors`) ~18 s local** — ใช้ Hirschberg `_edit_script` คำนวณ alignment ทุก run ทุกครั้งที่เปิด DB ใช้แค่ 0.32 s (11 query, 36k แถว) ที่เหลือคือ CPU
2. **Matrix ~5.3 s / Calibration ~4.3 s local** — 13 query 0.33 s; เวลาที่เหลือคือสร้าง ORM object ~36k แถว + คำนวณใน Python
3. **เปิด test case 0.58–0.70 s local** — `compare_field` 382 ms (ตัดคำไทย 134 ms), scan JSON แบบซ้ำ (`_has_deferred`) 148 ms
4. **Crop ของ PDF 114 ms/ภาพ local** — render หน้า PDF ใหม่ทุก crop; หน้า Dataset เรียก crop ทีละภาพ (คิวฝั่ง frontend + image lock ฝั่ง backend)
5. **ผู้ใช้พร้อมกันทำให้ระบบค้างทั้งตัว (มีอยู่แล้วใน main)** — route ภาพ/หน้า PDF/metadata เป็น `async` แต่ค้น DB แบบ synchronous บน event loop เมื่อ pool (5+10 connection) เต็ม event loop รอ connection ที่ต้องอาศัย event loop คืน → ทุกคำขอค้างจน pool timeout 30 s แล้ว 503 (25 client: 2.3 req/s) ยืนยันด้วย `py-spy dump` บนโค้ดเดิม ยิ่ง DB ไกล connection ยิ่งถูกถือนาน จึงเกิดง่ายขึ้นมากหลังย้าย
6. **OCR job ไวต่อ RTT ไป Neon** (รอบ 2: ไม่เกี่ยวแล้ว — DB อยู่บน server เดียวกัน) — worker ทำ ~17 DB round trip แบบ synchronous ต่อ unit; ที่ RTT 40 ms job 80×5 (mock) ใช้ 743 s แทน 251 s (+1.2 s/unit) ปัจจุบันไม่เห็นผลเพราะ Railway กับ Neon อยู่สิงคโปร์ทั้งคู่
7. **Network** — endpoint อ่านข้อมูลใช้ query น้อย (7–13) แต่แต่ละคำขอมี ~4 round trip คงที่ (pre-ping, BEGIN, query, ROLLBACK): page image 15 → 188 ms ที่ RTT 40 ms

ไม่พบปัญหา N+1 หรือ query ที่ขาด index ในเส้นทางหลัก (จำนวน query คงที่ต่อ endpoint ไม่โตตามจำนวนแถว)

## 4. สิ่งที่ปรับ (เฉพาะที่วัดแล้วว่าเป็นคอขวด)

| # | การเปลี่ยน | ไฟล์ | ผลต่อความถูกต้อง |
|---|---|---|---|
| 1 | JSON streaming: เปลี่ยนการตรวจ `Deferred` จาก scan ซ้ำทุกระดับ (O(depth × size)) เป็น scan ครั้งเดียว | `backend/app/services/json_response.py` | byte ของ response เหมือนเดิม — test 22 ข้อผ่าน + เทียบ byte ต่อ byte กับโค้ดเดิม |
| 2 | ผลตัดคำไทย (newmm) ใช้ซ้ำ **ภายในคำขอเดียว** (รอบ 2: เดิมเก็บข้ามคำขอ ซึ่งเก็บข้อความ GT ไว้ในหน่วยความจำ — เปลี่ยนเป็นต่อคำขอ ทิ้งเมื่อคำขอจบ) | `backend/app/services/metrics_service.py`, `backend/app/main.py` | newmm เป็นฟังก์ชันบริสุทธิ์ คืนสำเนา list ทุกครั้ง; test ยืนยันว่าไม่มี cache นอกคำขอ และแต่ละคำขอได้ cache ใหม่ |
| 3 | Crop ของ PDF ใช้ภาพหน้าเดียวกับ page-preview cache ที่มีอยู่แล้ว แทน render ใหม่ทุก crop | `backend/app/services/test_case_service.py` | เฉพาะเส้นทางแสดงผล (crop thumbnail) — OCR ยัง render ผ่าน `page_image` เหมือนเดิม; byte ของ crop เหมือนเดิม; ROI นอกหน้า → 422, ไฟล์หาย → 404 เหมือนเดิม (test ใหม่ 3 ข้อ) |
| 4 | Route ภาพ/หน้า PDF/metadata: ย้ายการค้น DB ไป threadpool (`run_in_threadpool`) — ไม่ย้ายการ render (ยังอยู่ใต้ image lock เหมือนเดิม) | `backend/app/services/preview_service.py` | response เท่าเดิม; test ใหม่ยืนยันว่าไม่มี SQL บน event loop (fail กับโค้ดเดิม); 25 client ที่ RTT 40 ms: 2.3 → 56.4 req/s ไม่มี 5xx |
| 5 | Frontend เรียก API แบบ same origin ได้ (`NEXT_PUBLIC_API_BASE_URL=""`) | `frontend/lib/api.ts` | ไม่ตั้งค่า = localhost:8000 เหมือนเดิม; Vercel/Railway ไม่กระทบ |
| 6 | การย้ายไป server เอง: ไม่มี sleep/cold start, ใกล้ Gateway (6 ms), nginx gzip + keepalive | `docker-compose.prod.yml`, `deploy/` | — |

## 5. สิ่งที่ทดลองแล้ว **ไม่ใช้**

| แนวทาง | ผล | เหตุผล |
|---|---|---|
| Vectorize bootstrap CI ด้วย NumPy (ถ่ายโอน state MT19937 ให้ได้ค่าเท่ากันเป๊ะ) | ผลเท่ากัน แต่ wall time ช้าลง 31 → 43 ms | cProfile ทำให้ `random.choices` ดูแพงเกินจริง — ย้อนกลับ |
| Cache edit script / ผล analytics ข้ามคำขอ | — | ขัดกับหลักการออกแบบ "ไม่ cache ผลคำนวณที่อ่อนไหวข้ามคำขอ" — ต้องให้เจ้าของตัดสินใจ |
| เปลี่ยนอัลกอริทึม alignment | — | เสี่ยงให้ตำแหน่ง error event ต่างจากเดิม = เปลี่ยนผลประเมิน — ไม่ทำ |
| เพิ่ม uvicorn workers / เพิ่ม concurrency ของ OCR / ขยาย DB pool | — | job consumer ต้องมีตัวเดียว และข้อกำหนดห้ามเพิ่ม concurrency โดยไม่ได้วัด — ปัญหาผู้ใช้พร้อมกันแก้ที่ต้นเหตุ (event loop) แทนการขยาย pool |
| ย้ายการ render PDF ของ preview ไป threadpool | — | คำขออื่นจะได้ 429 ระหว่าง render (เดิมรอ) = เปลี่ยนพฤติกรรม UI |
| ย้ายการคำนวณไป browser | — | ข้อกำหนดห้าม |

## 6. งานที่แนะนำต่อ (ต้องการการตัดสินใจ)

1. Error Analysis: **ทำแล้วรอบ 2** (จัดเรียง/นับครั้งเดียวต่อคู่ข้อความที่ซ้ำกันภายในคำขอ 18.7 → 5.0 s, response เท่ากันทุก byte — PERFORMANCE_BENCHMARK ข้อ 8.5) · Matrix / Calibration: ยังไม่ทำ (ต้นทุนหลักคือสร้าง ORM ~36k แถว; การอ่านแบบเบาเป็นงานแยกขนาดใหญ่)
2. Cache ผล analytics ต่อ revision ของข้อมูล — ต้องให้เจ้าของอนุมัติ (ขัด design note)
3. ลด DB round trip ของ OCR job: **ทำแล้วรอบ 2** (SQL ต่อ job −36%, เวลาฝั่งแอป −24% ที่ RTT 0, recovery/fence/replay ผ่าน — PERFORMANCE_BENCHMARK ข้อ 8.1) · DB ย้ายมาอยู่เครื่องเดียวกัน (RTT ~0.2 ms) ความเสี่ยงเรื่อง RTT ไป Neon จึงหมดไป
4. route `async` อื่นที่ค้น DB บน event loop (สร้าง job, run, ลบ case, ทดสอบ connection) — ใช้ไม่บ่อยจึงเสี่ยงต่ำกว่า route ภาพ แต่ควรย้ายแบบเดียวกัน
5. หน้า pipelines เรียก test-case / upload-config / page image ซ้ำ 2 ครั้ง (พบใน trace production) — น่าจะเกิดจากการ remount ระหว่าง stage (key `id:stage`) ยังไม่ได้แก้
