# OCRLab — สเปก Server และค่าที่แนะนำ

ทุกตัวเลขมาจากการวัด (PERFORMANCE_BENCHMARK.md ข้อ 8) หรือเพดานที่โค้ดบังคับ ตัวที่เป็นการประมาณเขียนว่า **(ประมาณ)** ตัวที่ต้องวัดบน server จริงอยู่ในข้อ 6
การวัดทำบน laptop (Windows + Docker Desktop) ไม่ใช่ server จริง — ใช้เป็นขอบเขต ไม่ใช่ตัวเลขรับประกัน

## 1. Server เป้าหมาย (ที่ IT จัดให้)

| รายการ | ค่า | พอหรือไม่ |
|---|---|---|
| CPU | AMD Ryzen 5 3600, 6 core / 12 thread | พอ — stack ใช้ไม่เกิน ~2 core พร้อมกัน (backend 1 process ≈ 1–1.5 core, PostgreSQL ≤ 1 core ตอน job) |
| RAM | 30 GiB (ใช้ร่วมกับระบบอื่น) + swap 8 GiB | พอ — limit รวมของ stack 2.6 GiB, ใช้จริง ~0.2 GiB ตอนว่าง ~0.6 GiB ตอนใช้งานหนัก |
| GPU | ไม่มี / ไม่ต้องใช้ | OCR ทำที่ Model Gateway ภายนอก |
| Docker | Engine 29.7.2, Compose 5.4.0 | ผ่าน (ต้องการ Engine ≥ 24, Compose v2 ≥ 2.20) |
| Disk | ไม่ได้ระบุ | ต้องการ ≥ 30 GB ว่าง (ข้อ 4) |

## 2. ส่วนประกอบและหน่วยความจำที่วัดได้

| service | image | limit (ค่าเริ่มต้น) | ว่าง (วัดใน compose) | สูงสุดที่วัดได้ |
|---|---|---|---|---|
| `proxy` nginx | `nginx:1.29-alpine` (94 MB) | 128 MiB | 15 MiB | 20 MiB |
| `frontend` Next.js standalone | `ocrlab-frontend` (329 MB) | 512 MiB | 40 MiB | 78 MiB (ใน compose); 76 MiB ภายใต้ 25 client |
| `backend` FastAPI 1 process | `ocrlab-backend` (772 MB) | 1 GiB, 2 CPU | 99 MiB | job 80×5 / 240×5: RSS ~155 MB · เปิดหน้าผลทั้งหมดของ job 240×5: ~290 MB |
| `postgres` PostgreSQL 18.7 | `postgres:18-alpine` (449 MB) | 1 GiB, 2 CPU, shm 256 MiB | 47 MiB | 151 MiB (job + pg_dump + restore) |
| **รวม** | | **2.6 GiB** | **~0.2 GiB** | **~0.55 GiB** |

ตอน build image บน server (`--build`): Next.js build + `npm ci` ใช้ RAM ~1–2 GB ชั่วคราว **(ประมาณ ไม่ได้วัด)** — 30 GiB เหลือพอ ถ้า RAM ของเครื่องแน่นในอนาคต ให้ build บนเครื่องอื่นแล้วนำ image เข้า (SERVER_DEPLOYMENT_GUIDE ข้อ 5)

## 3. ค่าที่แนะนำ (capacity profile)

| ค่า | แนะนำ | ช่วงที่อนุญาต | เหตุผล |
|---|---|---|---|
| `OCR_JOB_MAX_FIELDS` | **80** (80×5 = 400 unit) | 1–240 | 80×5 = baseline ที่ release แล้วและวัดครบ; 160/240 Field วัดครบด้วย mock (benchmark ข้อ 8.2) ใช้ได้เมื่อจำเป็น แต่ job 240×5 ใช้ ~12 นาทีกับ mock และนานกว่านั้นกับ Gateway จริง · เกิน 240 = backend ไม่ start · 480×5 = ทดลองเท่านั้น ไม่อนุมัติ |
| Pipelines ต่อ job | 5 (คงที่ในโค้ด) | — | |
| `OCR_QUEUE_CAPACITY` | **5** | 1–20 | จำนวน job ที่รับเข้าคิว (รัน **ทีละ 1** เสมอ) เพิ่มได้ถ้าผู้ใช้หลายคนส่งงานพร้อมกันบ่อย — ไม่เพิ่มภาระ CPU/RAM แค่รอนานขึ้น |
| `OCR_GATEWAY_BATCH_SIZE` | **16** (ค่าเริ่มต้นใหม่) | 1–16 | REC ทุกบรรทัดของ Field เดียวส่งในคำขอเดียว (≤ 16 ภาพ) — วัดกับ Gateway จริง: ผลเท่ากันทุกตัวอักษร, คำขอลด 6–8 เท่า, 429 ลดลง; ตั้ง 1 = แบบเดิม |
| `OCR_MAX_CONCURRENT_TASKS` / `_FIELDS` | **1** | 1–8 | ไม่ได้ทดสอบการยิงพร้อมกันกับ Gateway จริง (Gateway ตอบ 429 ตั้งแต่ส่งทีละคำขอ) — ห้ามเพิ่มโดยไม่วัด |
| uvicorn workers | **1** (ใน Dockerfile) | — | job consumer ต้องมีตัวเดียว; ห้ามเพิ่ม |
| DB connection pool | ค่าเริ่มต้น SQLAlchemy (5 + overflow 10) + `pool_pre_ping` | — | ที่ RTT ~0.2 ms (PostgreSQL ในเครื่อง) pool ไม่ใช่คอขวด; ไม่ต้องปรับ |
| PostgreSQL | ค่าเริ่มต้นของ image + `shm_size: 256m` | — | DB ขนาด production เล็ก (dump 8.4 MB) — ไม่ต้อง tune |
| `OCRLAB_BACKEND_MEMORY` / `_CPUS` | 1g / 2 | | สูงสุดที่วัดได้ ~290 MB เหลือ headroom 3 เท่า |
| `OCRLAB_DB_MEMORY` / `_CPUS` | 1g / 2 | | สูงสุดที่วัดได้ 151 MiB |
| `OCRLAB_FRONTEND_MEMORY` | 512m | | |

## 4. Disk

| รายการ | ขนาด |
|---|---|
| image ทั้ง 4 ตัว | ~1.6 GB (+ build cache หลาย GB ถ้า build บน server) |
| ข้อมูล PostgreSQL | DB production (dump บีบอัด 8.4 MB) ~50–150 MB หลัง restore + index **(ประมาณ)**; DB ทดสอบสังเคราะห์ 252 case / 28k Field = 172 MB |
| ไฟล์เอกสาร (storage) | ~56 MB ปัจจุบัน เพิ่มตาม upload (≤ 10 MiB/ไฟล์) |
| backup | dump DB ~7–9 MB/ครั้ง + storage tar — เก็บกี่ชุดตามนโยบาย |
| log | จำกัด 30 MB/service (json-file 3 × 10 MB) |

แนะนำ ≥ 30 GB ว่างบน SSD

## 5. ผู้ใช้พร้อมกัน

วัดบน laptop (client ยิงต่อเนื่องไม่มีช่วงพัก — หนักกว่าผู้ใช้จริง): 10 client 47 req/s p95 ≤ 0.84 s · 25 client 56 req/s p95 ≤ 1.64 s · ไม่มี 5xx
หน้า Error Analysis (~5–7 s), หมวดเอกสาร (~6 s), Matrix (~4.6 s), Calibration (~3.6 s) บนข้อมูลทดสอบ 252 case (ใน compose, limit 2 CPU) ใช้ CPU ของ backend process เดียว — ถ้าหลายคนเปิดพร้อมกัน จะช้าลงตามจำนวนคน (Python GIL) ทุกหน้ามี spinner + ข้อความบอกว่ากำลังโหลด
OCR: ทีละ 1 job ทั้งระบบ (ออกแบบไว้)

## 6. ต้องวัดบน server จริง (ใช้ `deploy/scripts/measure-latency.sh`)

- RTT ไป Model Gateway และเวลาต่อ Field จริง (laptop: TCP 13.9 ms + TLS 24.3 ms ต่อ connection)
- ขนาด response จริงของ Gateway ระหว่าง job (ถ้าใหญ่ status poll ระหว่าง job จะช้า — benchmark ข้อ 8.4)
- ความเร็ว CPU ต่อ core สำหรับหน้า analytics
- PostgreSQL ในเครื่อง: script ควรรายงาน `SELECT 1` ≤ 1 ms (laptop: median 0.2 ms)
