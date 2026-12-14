# OCRLab — Cleanup Report

Branch `feature/server-migration-readiness` (จาก main `4288f5f`). ไม่ได้ใช้คำสั่งลบแบบเหมา (`git clean -fdx` ฯลฯ) ลบเฉพาะไฟล์ที่ตรวจแล้วว่าไม่มีใครอ้างอิง

## 1. สิ่งที่ลบ

| ไฟล์ | ขนาด | เหตุผล | ตรวจสอบ |
|---|---|---|---|
| `design-qa.md` | 21,307 B | บันทึก QA ของงานออกแบบที่เสร็จแล้ว | `git grep` พบการอ้างอิงเฉพาะในไฟล์ตัวเอง |
| `docs/g6-memory-comparison.png` | 75,497 B | รูปประกอบที่ไม่มีเอกสารใดลิงก์ | `git grep g6-memory-comparison` ไม่พบ |
| `postman/staging/dataset-read-comparison.json` | 484 B | ผลวัดเก่าที่ไม่มี script/เอกสารใดอ่าน | `git grep dataset-read-comparison` ไม่พบ |
| **รวม** | **97,288 B** | | |

ขนาด repo (ผลรวม blob ที่ track): main 648 ไฟล์ 9,199,240 B → branch นี้ 645 ไฟล์เดิม −97,288 B แล้วเพิ่มไฟล์ deploy/เอกสาร/test ใหม่ (ดูส่วนที่ 4) การลบนี้เล็ก — ขนาดที่มีผลจริงคือ image และ build context ซึ่งถูกกันด้วย `.dockerignore` อยู่แล้ว

## 2. สิ่งที่แก้ (ไม่ใช่ลบ)

| ไฟล์ | การแก้ | เหตุผล |
|---|---|---|
| `docs/supported-workload.md` | 80/3, 240 → 80/5, 400 | เพดานที่เจ้าของล็อกไว้คือ 80 Fields × 5 Pipelines = 400 (ค่าใน `MAX_JOB_*`) |
| `docs/multifield-incremental-ocr.md` (บรรทัด 7, 9, 45) | ปรับข้อความ capacity ปัจจุบันเป็น 400 และคำนวณจำนวน request ใหม่ (`80 × 6 × 4 = 1920`) | เหมือนข้างบน — เอกสาร release ที่ลงวันที่ไว้แล้ว (เช่น `multifield-release-verification.md`, `ux-stability-release.md`) คงไว้เป็นบันทึกประวัติ |
| `frontend/.dockerignore` | `playwright.config.ts` → `playwright*.config.ts` | **build image frontend ล้มเหลวจริง** (TS2307 จาก playwright config 4 ไฟล์ที่ไม่ได้ถูกกัน) — แก้แล้ว build ผ่าน |
| `.gitignore` | `deploy/*.env` (ยกเว้น `*.env.example`) | กัน secret ของ server ไม่ให้เข้า git |

## 3. การจัดประเภท (ไม่ได้ลบ)

| ประเภท | รายการ | หมายเหตุ |
|---|---|---|
| **GENERATED / REBUILDABLE** | `backend/.venv` (372 MB), `frontend/node_modules` (453 MB), `frontend/.next`, `__pycache__`, `.pytest_*`, `.ruff_cache`, `postman/staging/__pycache__`, `storage/.preview-cache` | ไม่อยู่ใน git และไม่เข้า image (ถูก ignore); สร้างใหม่ได้ด้วย `pip install -r requirements-lock.txt` / `npm ci` |
| **REQUIRED FOR PRODUCTION** | `backend/app`, `backend/alembic` + `alembic.ini`, `backend/requirements-runtime-lock.txt`, `backend/Dockerfile`, `docker-entrypoint.sh`, `frontend/` (ยกเว้น tests), `package-lock.json`, `docker-compose.prod.yml`, `deploy/` | |
| **REQUIRED FOR DEVELOPMENT** | `backend/tests` (4.0 MB), `frontend/tests` (952 KB), `scripts/resource_gate` (benchmark harness), `backend/requirements-lock.txt`, `docker-compose.yml` (local dev), `playwright*.config.ts`, `postman/` collections | tests/harness ต้องเก็บไว้ตามข้อกำหนด |
| **LEGACY COMPATIBILITY** | `render.yaml` (ค่าเก่า ไม่ได้ใช้ deploy), การตั้งค่า Railway/Vercel (อยู่ใน dashboard ของแต่ละบริการ ไม่มีไฟล์ใน repo), synchronous `/run` endpoint | คงไว้เพื่อ rollback ไป Railway/Vercel |
| **REQUIRES OWNER APPROVAL** | ดูตารางถัดไป | |

### รายการที่ต้องให้เจ้าของตัดสินใจ

| รายการ | ขนาด | ข้อสังเกต | ข้อเสนอ |
|---|---|---|---|
| หลักฐานผลวัด JSON/PNG ใน `postman/staging` และ `docs` (34 ไฟล์) | ~4.6 MB (ใหญ่สุด `postman/staging/full-scale-results.json` 2.6 MB) | เอกสารบางฉบับอ้างถึงเป็นหลักฐานของ release เก่า | ย้ายไปที่เก็บหลักฐาน (เช่น release asset) แล้วลบจาก repo |
| adapter `hutch_full.py`, `thai_ft_v2.py` | เล็ก | import เฉพาะจาก tests ไม่มี path production เรียก | เก็บไว้ (ข้อกำหนด: ห้ามลบ OCR adapter) จนเจ้าของยืนยัน |
| `api/openthai2_ocr_text` | — | service แยก ไม่อยู่ใน compose | ตัดสินใจว่าจะย้ายไป repo ของตัวเองหรือไม่ |
| `render.yaml` | เล็ก | ค่าล้าสมัย | ลบเมื่อยืนยันว่าไม่ใช้ Render |
| `docker-compose.yml` (dev) | — | ค่า default ใน dev (20 MB, 40 MP, 500 หน้า, 200 DPI, 64 MB) สูงกว่าเพดานจริงในโค้ด (10 MiB, 2 MP, 20 หน้า, 140, 8 MB) — โค้ดบังคับเพดานอยู่แล้วจึงไม่อันตราย แต่ทำให้เข้าใจผิด | ปรับให้ตรงเพดาน |
| `uvicorn[standard]` extras ใน runtime lock (watchfiles, websockets, PyYAML, …) | ~10 MB ใน image | บางตัวใช้เฉพาะ `--reload`; แต่ `httptools`/`uvloop` ให้ความเร็วบน Linux | คงไว้ — การเอาออกเปลี่ยน dependency set โดยได้ประโยชน์น้อย |
| `sharp` | — | ใช้ใน `frontend/tests/outline-audit.ts` แต่ไม่ได้ประกาศใน `package.json` | เพิ่มเป็น devDependency ถ้ายังใช้ test นี้ |

ตรวจแล้วว่า **ไฟล์ frontend และ npm dependency ทุกตัวถูกใช้งาน** และ backend ไม่ได้ import `fitz` (PyMuPDF) — ใช้ `pypdfium2`

## 4. ไฟล์ที่เพิ่ม

`docker-compose.prod.yml`, `deploy/nginx/ocrlab.conf`, `deploy/nginx/ocrlab-tls.conf.example`, `deploy/production.env.example`, `deploy/scripts/{verify.sh,storage_manifest.py,backup-storage.sh}`, `docs/server/*.md`, `backend/tests/test_word_cache.py`, `backend/tests/test_pdf_crop_cache.py`, `backend/tests/test_preview_off_loop.py`, `vercel.json` + `frontend/vercel.json` (กัน Vercel build branch นี้ — **ต้องเอาออกก่อน merge**)

## 5. ขนาดของสิ่งที่ deploy

| สิ่งที่วัด | ขนาด |
|---|---|
| backend image | 772 MB (site-packages 463 MB: OpenCV 162 MB, numpy 70 MB, pythainlp 64 MB) |
| frontend image | 329 MB (ตัวแอป standalone 61 MB, ที่เหลือคือ node:24-alpine) |
| nginx image (`nginx:1.29-alpine`) | 93.5 MB |

ขนาด image backend มาจาก OpenCV/numpy/pythainlp ซึ่งจำเป็นต่อการ crop/render/ตัดคำ ไม่ได้ลดเพราะต้องเปลี่ยน dependency ที่ใช้คำนวณผล
