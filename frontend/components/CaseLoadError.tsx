import Link from "next/link";
import { APIError } from "@/lib/api";

/** A test case the backend reports as absent (deleted or a wrong link), not a failed request. */
export const isMissingCase = (error: unknown) => error instanceof APIError && error.status === 404 && !error.routeMissing;

export default function CaseLoadError({ missing, message }: { missing: boolean; message: string }) {
  if (!missing) return <p role="alert">{message}</p>;
  return (
    <div className="space-y-3">
      <p role="alert">ไม่พบชุดทดสอบนี้ อาจถูกลบไปแล้วหรือลิงก์ไม่ถูกต้อง</p>
      <Link className="button secondary" href="/history">กลับไปประวัติ</Link>
    </div>
  );
}
