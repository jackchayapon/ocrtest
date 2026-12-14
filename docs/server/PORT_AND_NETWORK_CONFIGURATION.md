# OCRLab — Port และ Network บน Server บริษัท

สถานะ: เตรียมไว้แล้ว ยังไม่ได้ติดตั้งบน server จริง (ทดสอบแล้วบนเครื่อง local แบบแยกขาด)

## 1. ภาพรวม

```
ผู้ใช้ (browser)
   │ HTTPS 443  (HTTP 80 → redirect ไป 443)
   ▼
[proxy: nginx]  ── port เดียวที่เปิดออกนอกเครื่อง
   ├── /        → frontend:3000  (Next.js standalone, network ภายใน docker เท่านั้น)
   └── /api/*   → backend:8000   (FastAPI/uvicorn 1 process, network ภายใน docker เท่านั้น)
                     │
                     ├── ออก TCP 5432 → Neon PostgreSQL (ap-southeast-1) — TLS (sslmode=require)
                     ├── ออก HTTPS 443 → Model Gateway https://websolution.cdgs.co.th
                     └── ออก HTTPS 443 → External OCR Provider ที่ผู้ใช้บันทึกไว้ (เฉพาะ IP สาธารณะ)
```

- Browser เรียก `/api` ที่ origin เดียวกับหน้าเว็บ (same origin) ไม่มี CORS preflight และไม่มี mixed content
- Frontend ถูก build ด้วย `NEXT_PUBLIC_API_BASE_URL=""` จึงเรียก `/api/...` แบบ relative path ไม่มี URL ของ Railway/Vercel/localhost อยู่ใน bundle (ตรวจด้วย `deploy/scripts/verify.sh`)
- Next.js ไม่ได้เรียก API ฝั่ง server ทุก API call เกิดใน browser จึงไม่ต้องให้ frontend container ต่อ backend ตรง

## 2. ตาราง Port

| Port | ฟัง (bind) ที่ | ใช้ทำอะไร | เปิดออกนอกเครื่อง? |
|---|---|---|---|
| 443/tcp | proxy (host) | HTTPS ของผู้ใช้ | **ใช่** — เปิดเฉพาะเครือข่ายที่ IT อนุญาต |
| 80/tcp | proxy (host) | redirect → 443 (และ ACME ถ้าใช้) | ใช่ ถ้ามี HTTPS; ถ้าไม่มี HTTPS ให้เปิดเฉพาะ LAN |
| 8080/tcp | `127.0.0.1` (ค่าเริ่มต้นใน compose) | HTTP ภายในเครื่องสำหรับตรวจสอบ/หลัง proxy ของบริษัท | **ไม่** (loopback) |
| 3000/tcp | network `app` ใน docker | Next.js | **ไม่** — ไม่มี `ports:` |
| 8000/tcp | network `app` ใน docker | FastAPI | **ไม่** — ไม่มี `ports:` |
| 5432/tcp | ขาออกเท่านั้น | Neon PostgreSQL | ไม่มี port ขาเข้า — ไม่มี PostgreSQL บน server |

ค่าใน `docker-compose.prod.yml`:
- `OCRLAB_HTTP_BIND` (ค่าเริ่มต้น `127.0.0.1`) และ `OCRLAB_HTTP_PORT` (ค่าเริ่มต้น `8080`)
- ถ้าให้ nginx ตัวนี้รับผู้ใช้ตรง ให้ใช้ `OCRLAB_HTTP_BIND=0.0.0.0` และ `OCRLAB_HTTP_PORT=80` แล้วเปิดบรรทัด HTTPS ใน compose และใช้ `deploy/nginx/ocrlab-tls.conf.example`
- ถ้าบริษัทมี reverse proxy/load balancer ของตัวเองอยู่ข้างหน้า ให้คงค่า loopback (หรือ bind เฉพาะ IP ภายในที่ proxy บริษัทเข้าถึง) แล้วให้ proxy บริษัทส่ง `X-Forwarded-Proto: https` มา

## 3. Firewall

ขาเข้า (inbound): เปิด 443 (และ 80 ถ้าใช้ redirect/ACME) จากเครือข่ายผู้ใช้ที่ IT กำหนด และ SSH เฉพาะผู้ดูแล ห้ามเปิด 3000, 8000, 8080, 5432

ขาออก (outbound) ที่ต้องอนุญาต:

| ปลายทาง | Port | หมายเหตุ |
|---|---|---|
| Neon host ใน `DATABASE_URL` (`*.ap-southeast-1.aws.neon.tech`) | 5432 | ต้องผ่าน TLS ห้ามมี proxy ที่ตัด TLS |
| `websolution.cdgs.co.th` | 443 | Model Gateway (timeout ยาวสุด 600 วินาที ต่อคำขอ) |
| External OCR Provider ที่ผู้ใช้บันทึก | 443 (ตาม URL) | ระบบปฏิเสธ IP ภายใน/private อยู่แล้ว (SSRF guard) — ถ้า IT บล็อก internet ขาออก Provider ภายนอกจะใช้ไม่ได้ |
| Docker Hub / registry, PyPI, npm | 443 | เฉพาะตอน `--build` ถ้าบริษัทไม่ให้ออก internet ต้อง build image ที่อื่นแล้วนำเข้า (ดู SERVER_DEPLOYMENT_GUIDE) |
| NTP, DNS | 123/udp, 53 | เวลาเครื่องต้องตรง (lease ของ job ใช้เวลา DB เป็นหลัก แต่ log/TLS ต้องการเวลาถูก) |

วัด RTT จากเครื่องในไทย (TCP connect, ค่าต่ำสุด/มัธยฐาน): Neon 35.9/42.8 ms, Model Gateway 6.0/6.8 ms ถ้า server อยู่ในเครือข่ายเดียวกับ Gateway จะใกล้ Gateway มากขึ้นกว่า Railway (สิงคโปร์) แต่ไกล Neon เท่าเดิมหรือมากขึ้น ดูผลกระทบใน PERFORMANCE_BENCHMARK.md

## 4. Reverse proxy (deploy/nginx/ocrlab.conf)

| การตั้งค่า | ค่า | เหตุผล |
|---|---|---|
| `location /api/` → `http://ocrlab_backend` | ไม่ตัดและไม่เติม prefix | backend ประกาศ route ใต้ `/api` อยู่แล้ว (`proxy_pass` ไม่มี URI ต่อท้าย จึงส่ง path เดิม) |
| `location /` → `http://ocrlab_frontend` | | หน้าเว็บ + `/_next/static` |
| `client_max_body_size` | `11m` | backend รับ 10 MiB + 64 KiB และตอบ 413 พร้อมข้อความของตัวเอง |
| `proxy_read_timeout` / `proxy_send_timeout` (`/api/`) | 660 s | `MODEL_GATEWAY_TIMEOUT_SECONDS=600` + เผื่อ |
| `proxy_read_timeout` (`/`) | 60 s | |
| Streaming (NDJSON ของ run-pages) | backend ส่ง `X-Accel-Buffering: no` | nginx จึงไม่ buffer stream ไม่ต้องปิด buffering ทั้ง location |
| gzip | json, ndjson, js, css, svg | ตอบ test-case ขนาด ~0.9–2.8 MB → ~75 KB+ |
| Forwarded headers | `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto` (คงค่าจาก proxy บริษัทถ้ามี) | |
| Upstream keepalive | 16 | ลด connection setup ระหว่าง proxy↔app |
| `/healthz` | proxy ไป `/api/health` (ตรวจ DB + storage) | ใช้กับ load balancer / monitoring |
| HTTPS (`ocrlab-tls.conf.example`) | TLS 1.2/1.3, HSTS, 80→301 | cert วางที่ `${OCRLAB_CERT_DIR}` (นอก git, นอก image) |

backend ตั้ง `Cache-Control: private, no-store` ทุก response อยู่แล้ว proxy ไม่ cache API

## 5. CORS

เมื่อใช้ same origin browser ไม่ต้องใช้ CORS แต่ให้ตั้ง `CORS_ORIGINS` เป็น URL ที่ผู้ใช้เปิด (เช่น `https://ocrlab.<บริษัท>`) ห้ามใช้ `*`

## 6. สิ่งที่ห้ามทำโดยไม่ได้รับอนุมัติ

- ห้าม publish 3000/8000 หรือรัน PostgreSQL ที่เปิดออกภายนอก
- ห้ามตั้ง `OCRLAB_HTTP_BIND=0.0.0.0` บน HTTP ล้วนในเครือข่ายที่ไม่เชื่อถือ (ข้อมูลเอกสารและ GT ไม่ได้เข้ารหัสระหว่างทาง)
- ห้ามเพิ่ม `--workers` ให้ uvicorn (job consumer ต้องมีตัวเดียว)
