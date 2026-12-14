# OCRLab — สเปก Server ที่ต้องการ

ทุกตัวเลขมาจากการวัด (ดู PERFORMANCE_BENCHMARK.md) หรือเพดานที่โค้ดบังคับ ไม่ได้เดา ตัวที่ยังวัดไม่ได้เขียนว่า "ต้องยืนยันบน server จริง"

## 1. สรุป

| รายการ | ขั้นต่ำ | แนะนำ | ที่มา |
|---|---|---|---|
| CPU | 2 vCPU x86_64 | 4 vCPU | backend ใช้ CPU หนักกับ Matrix / Error Analysis / Calibration (Python 1 process ใช้ได้ ~1 core ต่อคำขอ) + Next.js + nginx + build |
| RAM | 4 GB | 8 GB | ดูตาราง 2 — stack ใช้จริง ~170 MiB idle / ~257 MiB ภายใต้ 25 client ต่อเนื่อง; limit ที่ตั้งรวม 1.6 GiB; ที่เหลือสำหรับ OS, Docker, page cache และตอน `--build` |
| Disk | 30 GB | 60 GB SSD | image ~1.2 GB + build cache (หลาย GB ตอน build) + log (จำกัด 30 MB/service) + ไฟล์เอกสาร (ปัจจุบัน ~56 MB, เพิ่มตามการ upload ≤ 10 MiB/ไฟล์) + backup |
| GPU | **ไม่ต้องใช้** | — | OCR ทั้งหมดทำที่ Model Gateway ภายนอก / Provider ภายนอก; ในเครื่องทำแค่ crop, render PDF (pypdfium2), ตัดคำไทย, คำนวณคะแนน |
| OS | Linux x86_64 ที่รองรับ Docker Engine (เช่น Ubuntu 22.04/24.04 LTS, RHEL 9) | | image เป็น linux/amd64 |
| Software | Docker Engine ≥ 24, Docker Compose v2 ≥ 2.20 | | ใช้ `mem_limit`, `depends_on: condition: service_healthy` |
| สิทธิ์ | user ที่อยู่ในกลุ่ม `docker` (ไม่ต้องให้ root แก่ผู้ดูแลแอป) | | container backend เริ่มเป็น root ภายใน container เพื่อ chown โฟลเดอร์ storage แล้วลดสิทธิ์เป็น uid 10001 ทันที |
| Network | ดู PORT_AND_NETWORK_CONFIGURATION.md | | ขาออก Neon:5432, Gateway:443 |
| Database | ไม่ต้องติดตั้ง | | ใช้ Neon เดิม |

## 2. หน่วยความจำที่วัดได้

| ส่วน | ค่าที่วัด | limit ใน compose |
|---|---|---|
| backend (FastAPI + OCR job 80×5) | idle 106 MiB cgroup (RSS 139 MiB); job 80×5: RSS สูงสุด 166 MB, cgroup peak 371 MB รวม file cache; GT 50k ตัวอักษร: RSS 176 MB | 1 GiB |
| frontend (Next.js standalone) | idle 43 MiB cgroup (RSS 92 MiB); สูงสุด 76 MiB ภายใต้ 25 client | 512 MiB |
| proxy (nginx) | 20 MiB | 128 MiB |

เพดานงาน (บังคับในโค้ด ไม่ได้ลด): upload 10 MiB, ภาพ 2 MP / 8000 px, PDF 20 หน้า (140 DPI), Job 80 Fields × 5 Pipelines = 400 units, OCR ทีละ 1 job, คิวรวม 5 job

## 3. ผู้ใช้พร้อมกัน

วัดบนเครื่องทดสอบ (laptop, DB RTT 40 ms, client ยิงต่อเนื่องไม่มีช่วงพัก — หนักกว่าผู้ใช้จริงที่มีช่วงอ่าน/คิด):

| client พร้อมกัน | throughput | p95 | ข้อผิดพลาด |
|---|---|---|---|
| 10 | 47 req/s | ≤ 0.84 s | ไม่มี 5xx |
| 25 | 56 req/s | ≤ 1.64 s | ไม่มี 5xx |

backend เป็น Python process เดียว จึงใช้ CPU ได้ ~1–1.5 core (ที่วัดได้สูงสุด 147%) — CPU ที่ single-thread เร็วมีผลมากกว่าจำนวน core หน้า Matrix / Error Analysis / Calibration ใช้ CPU 2–10 s ต่อการเปิดบนข้อมูลขนาด production (252 case) และแย่ง CPU กันใน process เดียว (Python GIL) — ถ้าผู้ใช้หลายคนเปิดพร้อมกัน แต่ละคนจะช้าลงตามจำนวนคน
OCR: ทีละ 1 job ทั้งระบบ (ออกแบบไว้ ห้ามเพิ่ม worker)

## 4. สิ่งที่ต้องยืนยันบน server จริง

- ความเร็ว CPU (single-thread) — หน้า Matrix/Error Analysis ขึ้นกับ CPU ต่อ core โดยตรง
- RTT จาก server ไป Neon (สิงคโปร์) และไป Gateway
- disk เป็น SSD และมีพื้นที่สำหรับ build cache
