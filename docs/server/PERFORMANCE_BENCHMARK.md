# OCRLab — Performance Benchmark (ก่อน / หลัง)

วันที่ 2026-12-14 · ก่อน = main `4288f5f` · หลัง = branch `feature/server-migration-readiness`
เครื่องวัด: Windows 11 laptop + Docker Desktop (ไม่ใช่สเปก server จริง — ใช้เปรียบเทียบสัมพัทธ์)
ข้อมูล: ฐานสังเคราะห์ `perf_base` (252 case / 1,483 run / 28,298 OCR field) และสำเนา UAT สำหรับ OCR จริง — **ไม่มีการทดสอบหนักบน Neon production**

## 1. วิธีวัด

| ชุด | วิธี | ใช้ตอบคำถาม |
|---|---|---|
| A/B สลับคำขอ | backend เก่า (A) และใหม่ (B) รันพร้อมกันบน DB เดียวกันที่ไม่เปลี่ยนแปลง ยิงคำขอสลับ A↔B 9 รอบ/endpoint (Error Analysis 3 รอบ) วัด p50 และเทียบ byte ของ response | ผลของการแก้โค้ด (ตัด noise ของเครื่อง) |
| Sequential + latency proxy | รันทีละชุด (base/cand) ที่ RTT ไป DB 0 ms และ 40 ms (TCP proxy หน่วงครึ่ง RTT ต่อทิศทาง) | ผลของระยะทางไป Neon หลังย้าย |
| Compose stack | `docker compose -f docker-compose.prod.yml up -d --build` ผ่าน nginx, DB ผ่าน proxy 40 ms, Model Gateway จริง | พร้อมใช้งานจริง, RAM/CPU, ผู้ใช้พร้อมกัน |
| Memory gate | `scripts/resource_gate` 80 Fields × 5 Pipelines (mock gateway ขนาดจริง) | peak memory ≤ 409.6 MB |

ข้อสังเกตเรื่องความเชื่อถือได้: ผลแบบ sequential รอบแรกแกว่ง ±15–30% ระหว่างรอบ (CPU ของ laptop) จึงใช้ A/B สลับคำขอเป็นตัวตัดสินผลของโค้ด ตัวเลขที่เคยดูเหมือนดีขึ้น ~15% ใน Matrix/Calibration/Error Analysis **ไม่จริง** เมื่อวัดแบบสลับ

## 2. ผลของการแก้โค้ด (A/B สลับ, RTT 0, p50 ms)

| Endpoint | ก่อน | หลัง | เปลี่ยน | Response เหมือนเดิม |
|---|---:|---:|---:|---|
| เปิด test case (median) | 299.8 | 202.1 | **−33%** | byte เท่ากัน |
| เปิด test case (largest, 2.8 MB) | 354.1 | 248.2 | **−30%** | byte เท่ากัน |
| Field crop ของ PDF | 62.9 | 11.8 | **−81%** | byte เท่ากัน |
| History (หน้าแรก) | 64.9 | 55.1 | −15% | byte เท่ากัน |
| History (limit 50) | 1,677 | 1,889 | +13% (ดูหมายเหตุ) | byte เท่ากัน |
| Matrix dashboard | 2,577 | 2,660 | ไม่ต่าง | เท่ากัน ยกเว้น `computation_ms` (ค่าเวลา — โค้ดเดิมเรียก 2 ครั้งก็ต่างกัน) |
| Calibration | 1,989 | 2,001 | ไม่ต่าง | byte เท่ากัน |
| Error Analysis | 9,290 | 9,341 | ไม่ต่าง | byte เท่ากัน |
| Dataset samples | 35.1 | 34.8 | ไม่ต่าง | byte เท่ากัน |
| Page image (PDF) | 7.7 | 7.6 | ไม่ต่าง | byte เท่ากัน |
| Error summary | 65.0 | 66.4 | ไม่ต่าง | byte เท่ากัน |
| Evaluation preview | 64.5 | 65.5 | ไม่ต่าง | byte เท่ากัน |
| Evaluation Excel | 84.6 | 84.7 | ไม่ต่าง | เนื้อหาเท่ากัน ยกเว้นเวลา "วันที่ส่งออก" (cell B6) และ `docProps/core.xml` |

แยกผล word cache อย่างเดียว (in-process, สลับเปิด/ปิด): test case median 444.5 → 337.1 ms, largest 364.0 → 268.1 ms, byte เท่ากัน; Error Analysis ไม่ต่าง (10,265 vs 10,303 ms)

หมายเหตุ History limit 50: A/B ข้าม process วัดซ้ำ 4 รอบได้ +13%, +4%, +2%, +4% จึงแยกตรวจใน process เดียว — สลับเฉพาะ `json_response` เก่า/ใหม่: 2,631 vs 2,618 ms (เท่ากัน); สลับเฉพาะ word cache: 1,953 vs 1,954 ms (เท่ากัน) → ส่วนต่างไม่ได้มาจากโค้ดที่แก้ เป็น noise ระหว่าง process (±4%) ตัวเลขข้อนี้รายงานตามจริงไว้ ไม่ได้ตัดทิ้ง
แยกผล `json_response` อย่างเดียว (in-process): test case largest 459.7 → 429.5 ms (−7%), History หน้าแรก 76.1 → 74.0 ms — ส่วนใหญ่ของการเร่ง test case มาจาก word cache

## 3. ผู้ใช้พร้อมกัน (compose stack ผ่าน nginx, client ยิงต่อเนื่องไม่มีช่วงพัก)

mix ต่อ client: หน้า `/`, `/history`, `/matrix`, หน้า evaluation, upload-config, pipelines, history API, test case, ภาพเอกสาร, Matrix API

| สถานการณ์ | ก่อนแก้ | หลังแก้ |
|---|---|---|
| 10 clients, DB RTT 40 ms | 25.1 req/s, p95 ≤ 1.5 s | 47.1 req/s, p95 ≤ 0.84 s |
| 25 clients, DB RTT 40 ms | **2.3 req/s, คำขอค้าง 30 s แล้ว 503** | **56.4 req/s, p95 ≤ 1.64 s, ไม่มี 5xx** |
| 25 clients, DB RTT 0 (native) | 3.4 req/s, ค้าง 60 s | 85.5 req/s, p95 ≤ 0.71 s |

สาเหตุ (มีอยู่แล้วใน main): route ภาพ/หน้า PDF/metadata เป็น `async` แต่ค้น DB แบบ synchronous บน event loop เมื่อ connection pool (5 + 10) ถูกใช้หมด event loop ทั้งตัวรอ connection ที่คำขออื่นต้องใช้ event loop เพื่อคืน → ค้างทั้งระบบจน pool timeout (30 s) ยืนยันด้วย stack dump (`py-spy`) แก้โดยย้ายเฉพาะการค้น DB ไป threadpool (test ใหม่ยืนยันว่าไม่มี SQL บน event loop และ fail กับโค้ดเดิม)
429 ของภาพเอกสารที่เห็นในทุกชุดเป็นการออกแบบเดิม (stream ภาพทีละ 1 เพื่อคุมหน่วยความจำ) frontend ต่อคิวและลองใหม่เอง

## 4. ผลของระยะทางไป Neon (sequential, โค้ดเดียวกัน)

| | RTT 0 | RTT 40 ms | หมายเหตุ |
|---|---:|---:|---|
| Page image | 15 ms | 188 ms | ~4 round trip ต่อคำขอ (pre-ping, BEGIN, query, ROLLBACK) |
| History page | 95 ms | 591 ms | |
| Test case (largest) | 703 ms | 902 ms | |
| OCR job 20×3 (mock 0.15 s) | 44 s | 130 s | |
| OCR job 80×5 (mock 0.15 s) | 251 s | 743 s | **+1.2 s ต่อ unit** |

OCR job ไวต่อ RTT มาก: worker ทำ ~17 round trip แบบ synchronous ต่อ unit (3 session สั้น: ตรวจผลเดิม → mark current → บันทึกผล; แต่ละ session มี pre-ping + BEGIN + fence + COMMIT) นับจริงด้วย SQLAlchemy event: 20×3 job = ~560 statement ของ worker + ~340 transaction
ใน production ปัจจุบัน Railway กับ Neon อยู่สิงคโปร์ทั้งคู่ (RTT ~1–2 ms) ผลนี้จึงไม่ปรากฏ แต่ **server ในไทยจะอยู่ห่าง Neon ~36–43 ms**

## 5. OCR จริงผ่าน stack ใหม่ (Model Gateway จริง, DB ผ่าน proxy 40 ms)

| งาน | เวลา | ผล |
|---|---:|---|
| ภาพ 2 Fields × 1 Pipeline (+ GT prefill) ผ่าน browser | 11.3 s | success |
| PDF หน้า 2, 1 Field × 1 Pipeline ผ่าน browser | 9.3 s | success |
| 12 Fields × 2 Pipelines, restart backend กลาง job | 149 s (รวมรอ lease 90 s) | completed 24/24, ไม่มี Field ซ้ำ/หาย, attempt 2 |

เทียบ production (timing ที่บันทึกไว้, wall_clock_v1): inference ที่ Gateway p50 1.33 s/Field, รวมต่อ Field p50 3.3 s — ~2 s/Field อยู่นอก inference บางส่วนคือระยะ Railway (สิงคโปร์) ↔ Gateway (ไทย, RTT จากไทย 6 ms) ซึ่งจะลดลงเมื่อย้าย แต่ DB round trip จะเพิ่ม ~0.7–1.2 s/unit (ข้อ 4) — **ผลสุทธิต้องวัดบน server จริง** (runbook ขั้น 14)

## 6. หน่วยความจำและขนาด

| ส่วน | idle | ภายใต้ 25 clients | หมายเหตุ |
|---|---:|---:|---|
| backend (cgroup) | 106 MiB | 161 MiB | process RSS idle 139 MiB (RSS นับ shared page ที่ cgroup ไม่นับ) |
| frontend Next.js (cgroup) | 43 MiB | 76 MiB | `next-server` RSS idle 92 MiB |
| proxy nginx (cgroup) | 20 MiB | 20 MiB | |
| **รวม stack** | ~170 MiB | ~257 MiB | ไม่รวม OS/Docker |
| backend ระหว่าง OCR job 80×5 (memory gate) | ก่อน: cgroup peak 372.3 MB, RSS 166.7 MB · หลัง: 371.2 MB, RSS 166.0 MB | | เพดาน 409.6 MB รวม file cache — gate เติม file cache ~220 MB โดยตั้งใจ; anon RSS ~120 MB; ทั้งสองผ่าน ไม่มี failure, event-loop lag สูงสุด 0.32 → 0.25 s |
| backend, GT 50,000 code point (gate `mismatch`) | หลัง: cgroup peak 373.0 MB, RSS 175.8 MB | | ผ่าน |

| Image | ขนาด |
|---|---:|
| backend | 772 MB |
| frontend | 329 MB |
| nginx:1.29-alpine | 93.5 MB |

Startup: `up -d --build` (มี layer cache) 45 s; `down` → `up -d` จนรับคำขอได้ 14.2 s (DB RTT 40 ms รวม alembic check)

## 7. เทียบเป้าหมาย

| เป้าหมาย | ผล |
|---|---|
| Peak RAM 250–300 MB | process RSS ของ backend สูงสุด 166–176 MB ระหว่าง job 80×5 / GT ใหญ่; stack ทั้งชุดภายใต้ 25 clients ~257 MiB (cgroup) — ถึงเป้า ค่า cgroup ของ gate (371 MB) รวม file cache ที่ kernel คืนได้ |
| Backend เร็วขึ้น 2× | ทำได้เฉพาะบางจุด: crop PDF 5.3×, test case 1.4–1.5×, ผู้ใช้พร้อมกัน 25 คน 24× (ไม่ค้างอีก) — Matrix/Calibration/Error Analysis ไม่เร็วขึ้น (ต้องเปลี่ยนการอ่านข้อมูล analytics ซึ่งเป็นงานใหญ่ ดู PERFORMANCE_AUDIT ข้อ 6) |
| ไม่ลดความถูกต้อง | response เท่ากันทุก byte (ยกเว้นค่าเวลา) ใน 13 endpoint; test backend 1,277 ผ่าน + test ใหม่ |

---

## 8. รอบที่ 2 — Server บริษัท + PostgreSQL บนเครื่องเดียวกัน (2026-12-14)

เป้าหมายหลักเปลี่ยนเป็น **PostgreSQL ใน stack เดียวกัน (RTT ≈ 0)** ตัวเลข RTT 20/40 ms ยังเก็บไว้เพื่อเปรียบเทียบ
เครื่องวัดยังเป็น laptop (ไม่ใช่ server จริง) · OCR = mock gateway profile `sized` (จำลอง response ตัวเลขขนาดจริง) ยกเว้นข้อ 8.3 ที่ใช้ Gateway จริงแบบควบคุมจำนวน
ทุกชุด: ข้อความ OCR + confidence ทุก Field เทียบด้วย digest และ GT prefill เทียบด้วย digest — **เท่ากันทุกรอบ** ระหว่าง main กับ candidate

### 8.1 OCR job — DB round trip (main `4288f5f` vs candidate)

การเปลี่ยน: fence + counter + current Field เป็น UPDATE เดียว; อ่านผลที่เก็บแล้วครั้งเดียวต่อ pipeline; `INSERT … ON CONFLICT DO NOTHING` บน key เดิม `(pipeline_run_id, field_index)` (ชนแล้วคืน counter ใน transaction เดียวกัน); งาน DB ของ worker ทำใน thread (`asyncio.to_thread`) ลำดับขั้นตอนเหมือนเดิมทุกอย่าง

**RTT 0 แบบควบคุม** (80×5 = 400 unit + prefill 80, ABBA สลับ main/candidate, เครื่องว่าง, ห้ามเครื่อง sleep):

| | main (2 รอบ) | candidate (2 รอบ) | เปลี่ยน |
|---|---:|---:|---:|
| เวลา job | 264.9 / 260.8 s | 259.8 / 260.0 s | −1% (เวลาเกือบทั้งหมดคือ Gateway) |
| เวลาฝั่งแอป (job − เวลา Gateway) | 24.0 / 22.9 s | 17.9 / 17.6 s | **−24%** |
| SQL statement ที่ส่งไป DB | 9,530 / 9,518 | 6,130 / 6,072 | **−36%** |
| CPU ของ PostgreSQL | 6.3 / 5.7 s | 5.0 / 5.0 s | **−17%** |
| CPU / RSS ของ backend | 126.9 / 122.9 s · 151 MB | 126.0 / 125.8 s · 154 MB | เท่าเดิม |

รอบแรก (`cand-r0-80x5` 278.9 s ช้ากว่า main) **ไม่ใช่ผลของโค้ด**: รันพร้อมงาน profiling ที่กิน CPU ทำให้ mock gateway ช้าลง (เวลา Gateway รวม 264.9 vs 225.0 s) ขณะที่เวลาฝั่งแอปยังต่ำกว่า (14.0 vs 21.6 s) — ยืนยันด้วยชุดควบคุมด้านบน

**RTT 20 / 40 ms** (เปรียบเทียบเท่านั้น, 1 รอบต่อจุด): 80×5 main 522.3 → 317.8 s (RTT 20), 776.4 → 403.5 s (RTT 40)

**ที่ทดลองแล้วตัดออก** (ช่วยเฉพาะ DB ระยะไกล ข้อกำหนดใหม่ห้ามเพิ่มความซับซ้อนเพื่อกรณีนี้): ping connection เฉพาะเมื่อว่างเกิน N วินาที (RTT 40: 103.4 → 91.9 s ต่อ job 20×3) และให้ "mark current" ทำพร้อมกับเรียก Gateway (91.9 → 76.6 s) — ที่ RTT 0 ประโยชน์เป็นศูนย์

**Recovery บน PostgreSQL จริง** (ไม่ใช่ SQLite): kill backend แบบ hard ระหว่าง unit 25 และระหว่างช่วง GT prefill → attempt 2 ทำต่อจนครบ 60/60, counter ไม่เกิน, digest ผล OCR และ GT เท่ากับ main — และโดยบังเอิญเครื่องทดสอบ sleep ~30 นาทีระหว่าง job 480×5 → lease หมด → attempt 2 ทำต่อจนครบ 2,400 unit + prefill "ready"
Test ขอบการขัดจังหวะ 6 จุด (`test_multifield_execution`) ผ่านทั้งหมด รวม "commit ล้มเหลวหลัง INSERT" (ปรับตัวตรวจจับใน test ให้ดู INSERT ที่ connection เพราะโค้ดใหม่ไม่ผ่าน ORM `session.new`)

### 8.2 ขีดจำกัดงาน (Capacity)

| Workload (mock, RTT 0) | unit + prefill | เวลา job | เวลาฝั่งแอป | backend RSS สูงสุด (job / ตอนเปิดหน้าผล) | หน้าผลทั้งหมด |
|---|---:|---:|---:|---:|---|
| 80×5 | 400 + 80 | 260 s | 18 s | 154 / 281 MB | 200 ทุกหน้า |
| 160×5 | 800 + 160 | 516 s | 31 s | 156 / 285 MB | 200 ทุกหน้า |
| 240×5 | 1,200 + 240 | 724 s | 37 s | 155 / 290 MB | 200 ทุกหน้า (Excel 2.7 s) |
| 240×5 ที่ RTT 40 ms | 1,200 + 240 | 1,622 s | 929 s | 155 / 276 MB | 200 ทุกหน้า |
| 480×5 (ทดลอง) | 2,400 + 480 | ใช้ไม่ได้ (เครื่อง sleep กลาง job) | — | 154 / 260 MB | **Evaluation preview / Excel = 413** ("Report input exceeds 200,000 characters") ต้องเลือก Field/Pipeline ให้แคบลง |

ข้อสรุป: เวลา job โตเชิงเส้นตามจำนวน unit (~0.5 s/unit ที่ mock 0.15 s) RAM ของ job ไม่โตตามขนาด (~155 MB) หน้าผลสูงสุด ~290 MB
→ ตั้งเพดานในโค้ด `JOB_FIELDS_CEILING = 240` (240×5 = 1,200 unit) ค่าเริ่มต้นยังเป็น 80×5 ปรับได้ด้วย `OCR_JOB_MAX_FIELDS` (ชื่อใหม่ — `MAX_JOB_FIELDS` เดิมยังถูกละเลย) เกินเพดาน = backend ไม่ยอม start
480×5 ยัง **ไม่อนุมัติ**: หน้า Excel/preview ทั้งชุดเกินขอบเขตรายงาน และยังไม่มีเวลา job ที่วัดได้ถูกต้อง
1 job ใหญ่ ≠ หลาย job ใหญ่พร้อมกัน: worker ทำทีละ 1 job เสมอ (`OCR_QUEUE_CAPACITY` คือจำนวนที่รับเข้าคิว ไม่ใช่จำนวนที่รันพร้อมกัน)

### 8.3 กลยุทธ์ส่งคำขอ OCR (Gateway จริง, ควบคุมจำนวน, เอกสารสังเคราะห์)

โค้ดเดิมรองรับอยู่แล้ว: REC ของ Field หนึ่ง (crop ทีละบรรทัด) ถูกส่งเป็น multipart `images` หลายรูปต่อคำขอได้ (`BatchGateway`, สัญญา Gateway รองรับ ≤ 30) แต่ release ล็อก `OCR_GATEWAY_BATCH_SIZE = 1` → Field ที่มี N บรรทัด = N คำขอ REC ต่อกัน
ทดสอบผ่าน job จริงของแอป, pipeline จริง (DET V6 baseline / REC V6 baseline), DB local แยก, เอกสารสังเคราะห์ภาษาไทย (ไม่มีข้อมูลจริง) รวม ~560 คำขอ:

| เอกสาร | REC ต่อคำขอ | คำขอ REC | เวลา REC รวม | เวลา job | ผล OCR |
|---|---:|---:|---:|---:|---|
| 12 Field × 4 บรรทัด (+prefill) | 1 | 96 | 19.3 s | 36.3 s / **55.1 s (429 ×15)** | — |
| | 8 | 24 | 16.3 s | 38.9 s (429 ×1) / 33.2 s | **เท่ากันทุกตัวอักษรและ confidence** |
| 3 Field × 16 บรรทัด (+prefill) | 1 | 96 | 19.4 s | 29.6 s | — |
| | 8 | 12 | 16.4 s | 26.6 s | เท่ากัน |
| | **16** | **6** | **14.6 s (−25%)** | **25.0 s (−16%)** | เท่ากัน |

- Gateway จำกัดอัตรา (HTTP 429) ตาม **จำนวนคำขอ** — batch 1 โดน 15 ครั้งในรอบเดียว (แต่ละครั้ง backoff ≥ 2 s) การลดคำขอ 6–8 เท่าจึงทั้งเร็วขึ้นและลดภาระ Gateway ที่ใช้ร่วมกัน
- เลือก **`OCR_GATEWAY_BATCH_SIZE = 16`** เป็นค่าเริ่มต้น (เพดาน 16) — **batch เฉพาะบรรทัดของ Field เดียวกัน**: Field ยังรันทีละ 1 จึงไม่มีการรวมคำขอข้าม Field, เวลา Gateway ของแต่ละ Field ยังเป็นผลรวมคำขอของ Field นั้นเอง (ไม่เฉลี่ยข้าม Field), ลำดับผลตามตำแหน่ง และถ้า Gateway ตอบจำนวนไม่ตรง = error (ไม่เลื่อนบรรทัด) — มี test
- แต่ละ run บันทึก `rec_batch_size` ใน provenance (`raw_response.timing`, แสดงใน Debug) เพื่อแยก run เก่า (ไม่บันทึก = 1 ต่อคำขอ) กับ run ใหม่ เวลาจึงไม่ถูกเทียบข้ามโหมดโดยไม่รู้ตัว ตั้ง `OCR_GATEWAY_BATCH_SIZE=1` ได้เพื่อกลับไปแบบเดิม
- pipeline `official` / `integrated` / External Provider ไม่ผ่าน `BatchGateway` (พฤติกรรมเดิม)

**ไม่ได้ทดสอบ / ไม่ใช้** (ไม่ได้อ้างว่าช้ากว่า):
- **Field พร้อมกัน (parallel) และ batch ข้าม Field (hybrid)** — ไม่ได้วัดกับ Gateway จริง เพราะ Gateway ตอบ 429 ตั้งแต่ส่งทีละคำขอแล้ว การยิงพร้อมกันเสี่ยงโดนจำกัดอัตราและกระทบผู้ใช้ Gateway คนอื่น และเวลาต่อ Field จะรวมการรอคิว GPU ของคำขออื่น (เทียบ latency ระหว่างโมเดลไม่ได้) — คงแบบเดิม (`OCR_MAX_CONCURRENT_*` = 1)
- **Keep-alive (ใช้ connection ซ้ำ)** — วัดต้นทุนสร้าง connection ไป Gateway ได้ TCP 13.9 + TLS 24.3 ms ≈ 5% ของเวลา job หลัง batch แต่ connection ที่ค้างใน pool อาจถูกฝั่ง server ปิดระหว่างใช้ซ้ำ → Field error โดยไม่จำเป็น และ POST inference ไม่ควร retry อัตโนมัติ — ไม่คุ้มความเสี่ยง

### 8.4 Event loop ระหว่าง OCR job

ระหว่าง job (ทั้ง main และ candidate) `GET /api/ocr-jobs/{id}` ใช้ ~480 ms (ตอนว่าง 7–9 ms) py-spy: ~65% ของ main thread อยู่ที่ `EnvelopeParser.feed` — ตัวกรอง JSON แบบ streaming ส่งทุก token ของ array ตัวเลขใน response (mock จำลอง ~3.3 MB/ภาพ) ผ่าน Python เพื่อไม่ให้สร้าง list ใหญ่ในหน่วยความจำ (การออกแบบเพื่อเพดาน 512 MB)
ทดลองย้ายการ parse ไป thread: **ไม่ดีขึ้น** (poll p50 478 → 505 ms, job +5%, CPU +8%) เพราะ GIL — ย้อนกลับ ไม่ใช้
Gateway จริงในการทดสอบข้อ 8.3 ตอบ REC 16 ภาพได้ภายในเพดาน response 8 MiB แปลว่า response จริงเล็กกว่า mock มาก (mock 16 ภาพ ≈ 53 MB) ผลนี้จึงน่าจะเกิดน้อยกว่าใน production — ต้องยืนยันบน server จริง (ดูขนาด response จาก Debug ของ run หรือจับเวลา `/api/ocr-jobs/{id}` ระหว่าง job จริง)

### 8.5 Analytics

| หน้า (perf DB 252 case, in-process, RTT 0) | main | หลัง | response |
|---|---:|---:|---|
| Error Analysis (char) | 18.7 s | 5.0 s | **SHA-256 เท่ากัน** |
| Error Analysis (word) | 15.6 s | 5.3 s | เท่ากัน |
| Error Analysis (substitution, limit 200) | 17.3 s | 4.9 s | เท่ากัน |
| Error Analysis (deletion, offset 50) | 17.2 s | 6.9 s | เท่ากัน |

(วัดตอนเครื่องมีงานอื่น ตัวเลขสัมบูรณ์สูงกว่าปกติ อัตราส่วนเชื่อถือได้เพราะวัดสลับกันในสภาพเดียวกัน)
สาเหตุ: 1,027 คู่ข้อความแต่ซ้ำกันเหลือ 250 คู่ — จัดเรียงและนับ error ครั้งเดียวต่อคู่ **ภายในคำขอเดียว** (ไม่เก็บข้ามคำขอ) + ลดงานซ้ำใน `_edit_script` (คำนวณ `min()` ครั้งเดียว, ตัด lambda ต่อตัวอักษร, หา split ด้วย list) — test ใหม่เทียบ edit script กับสำเนาโค้ดเดิมแบบสุ่ม 1,500 คู่ เท่ากันทุกตำแหน่ง
Word cache (รอบแรก) เปลี่ยนเป็น **ต่อคำขอ** — รอบแรกเก็บข้อความ GT ข้ามคำขอ ซึ่งขัดหลักการ "ไม่ cache ข้อมูลอ่อนไหวข้ามคำขอ" ประโยชน์ที่วัดได้ทั้งหมดมาจากการใช้ซ้ำในคำขอเดียวอยู่แล้ว
Matrix (~2.6 s) / Calibration (~2.2 s) ไม่ได้แก้: ต้นทุนหลักคือสร้าง ORM ~36k แถว การโหลดเฉพาะ run ล่าสุดลดได้ ~31% ของแถว (~0.5 s/หน้า) แต่ต้องแก้ loader ที่ 4 หน้าใช้ร่วมกัน — ไม่คุ้มความเสี่ยงในรอบนี้
Bootstrap CI ด้วย NumPy: ผลเท่ากันทุกบิต (400 กรณี) แต่เร็วขึ้นแค่ ~0.16 s/หน้า — ไม่ใช้

### 8.6 PostgreSQL 18 ใน Docker Compose (ข้อมูลสังเคราะห์เท่านั้น)

stack เต็ม `docker-compose.prod.yml` (proxy + frontend + backend + postgres:18-alpine) project แยก, pgdata ใหม่ว่าง, mock gateway — **ไม่ได้ใช้ dump production และไม่แตะ volume PostgreSQL 17 / UAT ที่มีอยู่**

| ตรวจ | ผล |
|---|---|
| version / PGDATA | PostgreSQL 18.7 · `/var/lib/postgresql/18/docker` (mount ที่ `/var/lib/postgresql`) |
| network | postgres ไม่มี port บน host; network `db` internal |
| restore (ซ้อมขั้นตอนจริง): dump สังเคราะห์ 6.9 MB (pg_dump 17, custom) → postgres อย่างเดียว → `pg_restore --no-owner --no-privileges --single-transaction --exit-on-error` → start ที่เหลือ | 8.4 s, exit 0 · 16 ตาราง เจ้าของ `ocrlab` · จำนวนแถวตรงต้นทางทุกตาราง (252 case, 1,483 run, 28,298 Field) · `alembic_version` = head (0014) |
| start + migration | ทุก service healthy · `verify.sh` 10/10 |
| OCR job ผ่าน nginx → backend → PG18 | 20×3: 60/60 สำเร็จ, `rec_batch_size` = 16 ใน provenance |
| restart backend กลาง job (80×3 ที่ 40/240) | restart 3 s → attempt 2 ทำต่อจนครบ 240/240, failed 0 |
| `down` → `up` | ข้อมูลครบ (253 case, 1,486 run, 28,358 Field) |
| `backup-db.sh` | dump 6.95 MB + `.sha256` (ตรวจได้หลังย้ายไฟล์) |
| restore backup ลง PostgreSQL 18 ใหม่ว่าง | จำนวนแถวเท่ากันทุกตาราง · md5 ของทุกแถว `ocr_fields` และ `test_cases` **เท่ากัน** |
| `measure-latency.sh` ใน stack | PostgreSQL `SELECT 1` median 0.2 ms, transaction 0.6 ms · new connection 49 ms (ครั้งเดียวต่อ connection ใน pool) |
| หน่วยความจำ | ว่าง: backend 99, postgres 47, frontend 40, proxy 15 MiB · peak: postgres 151, backend 115, frontend 78, proxy 20 MiB |

### 8.7 UX/UI (browser จริง Edge, ผ่าน compose stack, 1440×900 และ 390×844)

ทุกหน้า 14 หน้า × 2 ขนาด: HTTP 200, ไม่มี console error, ไม่มี horizontal overflow · หน้าที่โหลดนาน (Error Analysis, หมวดเอกสาร, Matrix, Calibration) มี spinner พร้อมข้อความ · ตารางเปลี่ยนเป็น card บนมือถือ

ปรับ 2 จุด (screenshot ก่อน/หลังเก็บไว้นอก repository):
1. **ความคืบหน้า OCR อยู่ใต้จอเมื่อกลับมาเปิดหน้า** — job ที่ยังรันอยู่ตอนเปิดหน้า: แผงความคืบหน้าอยู่ใต้รายการ Pipeline 18 ตัวที่ถูกล็อก (y ≈ 950–1240 บนจอ 900 px) ผู้ใช้เห็นแต่หน้าจอสีเทา → เลื่อนแผงความคืบหน้าเข้าจอ **ครั้งเดียว** เฉพาะ job ที่ยังทำงานตอนเปิดหน้า (ไม่ดึงหน้ากลับเมื่อผู้ใช้เลื่อนเอง, เคารพ reduced-motion, job ที่จบแล้วไม่เลื่อน) — e2e test ใหม่ 2 ข้อ
2. ปุ่มแท็บ "ตามประเภทเอกสาร" ในหน้าเปรียบเทียบตัดเป็น 2 บรรทัด → ไม่ตัดบรรทัด ความกว้างตามข้อความ

ไม่ได้ทดสอบแบบ visual: UI ที่เพดาน 240 Field (ทดสอบด้วย backend test + 80 Field ใน browser)

### 8.8 Evidence inventory (รอบนี้)

| รายการ | สถานะ |
|---|---|
| DB round trip ของ job (RTT 0/20/40), recovery บน PostgreSQL | VERIFIED (mock) |
| Capacity 80/160/240×5 | VERIFIED (mock) · 480×5 = ทดลอง, เวลาใช้ไม่ได้, รายงานเกินขอบเขต → ไม่อนุมัติ |
| REC batch 16 ภายใน Field | VERIFIED (Gateway จริง, เอกสารสังเคราะห์, ~560 คำขอ) — ผลเท่ากัน, เร็วขึ้น 16–25% |
| Field พร้อมกัน / batch ข้าม Field / keep-alive | NOT TESTED กับ Gateway จริง (ความเสี่ยง rate limit) — ไม่ใช้, ไม่อ้างว่าช้ากว่า |
| Error Analysis dedupe, word cache ต่อคำขอ | VERIFIED (response เท่ากันทุก byte, test) |
| PostgreSQL 18 compose: migration, startup, persistence, backup, restore | VERIFIED (ข้อมูลสังเคราะห์) |
| restore dump production จริง | BLOCKED (ไม่ได้รับมอบหมายรอบนี้ — ทำบน server ตาม runbook) |
| Event loop ช้าระหว่าง job (response ใหญ่) | PARTIALLY VERIFIED — เกิดกับ mock 3.3 MB/ภาพ; Gateway จริงน่าจะเล็กกว่ามาก ต้องวัดบน server |
| เวลาจริงบน server เป้าหมาย (Ryzen 5 3600) | NOT TESTED — ต้องวัดหลังติดตั้ง (SERVER_REQUIREMENTS ข้อ 6) |
| Backend test suite | 1,295 passed, 10 skipped (หลังแก้ test ที่ตรึงชุด key ของ timing) |
| Frontend e2e ที่เกี่ยวข้อง | 84 + 24 passed; 6 ข้อใน `ocr-jobs` / `comparison-summary` fail **เหมือนกันบนโค้ด HEAD** ใน environment เดียวกัน (ต้องการ Gateway fixture แบบ integrated ซึ่ง mock ในเครื่องไม่มี) — ไม่ใช่ผลของการเปลี่ยน |
