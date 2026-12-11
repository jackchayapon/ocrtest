# พัฒนาด้วย VS Code (Windows)

1. เปิดโฟลเดอร์ราก repository นี้ใน VS Code แล้วติดตั้งส่วนขยายที่แนะนำ
2. ครั้งแรก: `Terminal → Run Task → Setup Project` (ต้องมี Python 3.12, Node.js และ Docker Desktop)
3. กด **F5** (Full Stack) แล้วเปิด <http://127.0.0.1:3000>

| ส่วน | ค่า |
|---|---|
| Python | `backend/.venv` จาก `requirements-lock.txt` |
| Backend / Frontend | `127.0.0.1:8000` / `127.0.0.1:3000` |
| PostgreSQL | container `ocrlab-dev` ที่ `127.0.0.1:54329` (ฐาน `ocr_benchmark`; เทสต์ใช้ `ocrlab_test`) |
| ไฟล์อัปโหลด | `backend/storage/uploads` |

Backend จะ migrate ฐานข้อมูลและเริ่มรันงาน OCR ที่ค้างทันทีที่เปิด จึงห้ามต่อกับ Neon ที่ใช้งานจริง
Task, F5 และ terminal ของ workspace นี้กำหนด `DATABASE_URL` เป็นฐาน local เสมอ แม้ใน `.env` จะเป็นค่าอื่น

รัน OCR จริงได้เมื่อใส่ `MODEL_GATEWAY_*` ใน `.env` (ไม่ถูก commit) และเพิ่ม Pipeline ที่หน้าตั้งค่า เพราะฐาน local เริ่มจากว่าง

Task อื่น: Start Backend, Start Frontend, Start Full Stack, Stop Services, Database Migration,
Run Backend Tests, Run Frontend Tests, Run Playwright Tests
