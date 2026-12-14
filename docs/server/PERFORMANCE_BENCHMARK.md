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
