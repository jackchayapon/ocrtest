import Link from "next/link";

export default function NotFound() {
  return (
    <section className="panel panel-body max-w-xl space-y-3">
      <h1>ไม่พบหน้านี้</h1>
      <p className="text-slate-600">ลิงก์อาจไม่ถูกต้อง หรือหน้านี้ถูกย้ายแล้ว</p>
      <div className="flex flex-wrap gap-2">
        <Link className="button primary" href="/">ไปหน้าทดสอบ OCR</Link>
        <Link className="button secondary" href="/history">ไปที่ประวัติ</Link>
      </div>
    </section>
  );
}
