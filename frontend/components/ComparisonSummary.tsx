"use client";

import Link from "next/link";
import { ArrowRight, Info, Table2, Trophy } from "lucide-react";
import type { Comparison, Identity } from "@/types/comparison";
import type { MatrixRow } from "@/types";
import { percent } from "@/components/MatrixTable";

// One row per pipeline, laid out like the "สรุปผลการประเมิน OCR" block of the Excel export.
// Every number comes from /api/matrix (latest result per test case); the winner comes only
// from the existing paired decision engine. Nothing here ranks pipelines by a raw average.

export type DataStatus = "untested" | "failed" | "unevaluated" | "partial" | "complete";
const STATUS: Record<DataStatus, { label: string; tone: string }> = {
  untested: { label: "ยังไม่ทดสอบ", tone: "neutral" },
  failed: { label: "รันไม่สำเร็จทั้งหมด", tone: "error" },
  unevaluated: { label: "ยังไม่ประเมิน (รอ Ground Truth)", tone: "warning" },
  partial: { label: "ประเมินบางส่วน", tone: "warning" },
  complete: { label: "ประเมินครบ", tone: "success" },
};
export function dataStatus(row?: MatrixRow): DataStatus {
  if (!row || row.tests === 0) return "untested";
  if (row.successful_runs === 0) return "failed";
  if (row.evaluated_runs === 0) return "unevaluated";
  return row.evaluated_runs < row.tests ? "partial" : "complete";
}
const seconds = (ms: number | null | undefined) =>
  ms == null ? "—" : `${(ms / 1000).toLocaleString("en", { maximumFractionDigits: 2 })} วินาที`;
const nameOf = (id: string, pipelines: Identity[]) => pipelines.find((p) => p.pipeline_id === id)?.pipeline_name ?? id;

function conclusion(data: Comparison) {
  const d = data.overall, pair = d.featured_pair, winner = d.recommendation, minimum = data.minimum_documents;
  if (!data.pipelines.length)
    return { state: "no-pipelines", title: "ยังไม่มี Pipeline สำหรับเปรียบเทียบ", detail: "เพิ่มหรือเปิดใช้งาน Pipeline ก่อนเริ่มเปรียบเทียบ", reasons: [] as string[] };
  if (!data.latest_results)
    return { state: "empty", title: "ยังไม่มีผลทดสอบ OCR", detail: "เริ่มทดสอบ OCR และยืนยัน Ground Truth เพื่อเปรียบเทียบ", reasons: [] };
  if (winner && pair) {
    const other = nameOf(pair.a === winner ? pair.b : pair.a, data.pipelines);
    const gap = pair.mean_dcer_pp == null ? "" : ` · CER ต่ำกว่าประมาณ ${Math.abs(pair.mean_dcer_pp).toFixed(2)} จุดเปอร์เซ็นต์`;
    return { state: "recommended", title: `แนะนำ: ${nameOf(winner, data.pipelines)}`, detail: `เทียบกับ ${other} บนเอกสารชุดเดียวกัน ${pair.documents} ฉบับ${gap}`, reasons: [] };
  }
  if (pair && pair.documents >= minimum && pair.verdict !== "insufficient")
    return {
      state: "inconclusive", title: "ยังไม่มี Pipeline ที่ชนะชัดเจน", reasons: [],
      detail: `คู่หลัก (${nameOf(pair.a, data.pipelines)} กับ ${nameOf(pair.b, data.pipelines)}) เทียบบนเอกสารชุดเดียวกันครบ ${pair.documents} ฉบับแล้ว แต่ผลการเทียบเป็นคู่ยังไม่ชี้ผู้ชนะที่ชัดเจน`,
    };
  const r = d.readiness.reasons, needed = Math.max(0, minimum - (pair?.documents ?? 0));
  return {
    state: "insufficient", title: "ข้อมูลยังไม่พอสรุป",
    detail: !pair ? d.readiness.reason ?? "ต้องมี Pipeline ที่ใช้งานอยู่อย่างน้อยสองตัว"
      : needed ? `คู่หลักมีเอกสารที่เทียบตรงกัน ${pair.documents} จากขั้นต่ำ ${minimum} ฉบับ — ต้องเพิ่มอีก ${needed} ฉบับ`
      : `คู่หลักมีเอกสารที่เทียบตรงกัน ${pair.documents} ฉบับ แต่ยังไม่ผ่านเกณฑ์การเทียบคู่`,
    reasons: [
      r.missing_gt ? `ยังไม่ยืนยัน Ground Truth ${r.missing_gt} ชุด` : "",
      r.not_run ? `ยังไม่รันครบทั้งสอง Pipeline ${r.not_run} ชุด` : "",
      r.failed ? `รันไม่สำเร็จ ${r.failed} ชุด` : "",
      r.other ? `ยังประเมินไม่ได้ด้วยเหตุอื่น ${r.other} ชุด` : "",
    ].filter(Boolean),
  };
}

export function ComparisonSummary({ data, rows, onDetailed }: { data: Comparison; rows: MatrixRow[]; onDetailed: () => void }) {
  const result = conclusion(data), winner = result.state === "recommended" ? data.overall.recommendation : null;
  // Same membership and order as "All Pipelines" in Detailed mode.
  const ordered: Identity[] = [...data.overall.ranking, ...data.pipelines.filter((p) => !data.overall.ranking.some((r) => r.pipeline_id === p.pipeline_id))];
  const blank = result.state === "empty" || result.state === "no-pipelines";
  return <div className="comparison-summary" data-testid="comparison-summary">
    <section className="comparison-card comparison-summary-conclusion" data-testid="summary-conclusion" data-state={result.state} aria-label="ข้อสรุปปัจจุบัน">
      <div>
        {winner && <span className="comparison-recommended"><Trophy size={15} aria-hidden="true"/> แนะนำ</span>}
        <h2>{result.title}</h2>
        <p className="comparison-subtitle">{result.detail}</p>
        {result.reasons.length > 0 && <ul className="comparison-summary-reasons" aria-label="ชุดทดสอบที่ยังเทียบไม่ได้">{result.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
      </div>
      {blank
        ? <Link className="button primary" href={data.pipelines.length ? "/" : "/settings/pipelines"}>{data.pipelines.length ? "เริ่มทดสอบ OCR" : "ไปที่ตั้งค่า Pipeline"}</Link>
        : <button className="button secondary" onClick={onDetailed}>ดูรายละเอียดทั้งหมด <ArrowRight size={14} aria-hidden="true"/></button>}
    </section>
    {ordered.length > 0 && <section className="comparison-card comparison-summary-table">
      <h2><Table2 aria-hidden="true"/> สรุปผลราย Pipeline</h2>
      <p className="filter-note">ผลล่าสุดต่อชุดทดสอบของแต่ละ Pipeline · ช่องที่ยังไม่มีข้อมูลแสดง — (ไม่ใช่ 0%)</p>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="ตารางสรุปผลราย Pipeline">
        <table className="data-table" aria-label="สรุปผลราย Pipeline">
          <thead><tr>
            <th scope="col">Pipeline</th>
            <th scope="col">สถานะข้อมูล</th>
            <th scope="col" className="numeric" title="ค่าเฉลี่ย CER ของชุดทดสอบที่ยืนยัน Ground Truth แล้ว · ต่ำดีกว่า">CER เฉลี่ย&nbsp;↓</th>
            <th scope="col" className="numeric" title="ค่าเฉลี่ย WER ของชุดทดสอบที่ยืนยัน Ground Truth แล้ว · ต่ำดีกว่า">WER เฉลี่ย&nbsp;↓</th>
            <th scope="col" className="numeric" title="สัดส่วนชุดทดสอบที่ผลตรงกับ Ground Truth ทั้งหมด · สูงดีกว่า">Exact Match&nbsp;↑</th>
            <th scope="col" className="numeric" title="ชุดที่มีผลประเมิน / ชุดที่มีผลรันล่าสุด">ประเมินแล้ว / ทดสอบ</th>
            <th scope="col" className="numeric" title="ชุดทดสอบที่ผลรันล่าสุดไม่สำเร็จ">รันไม่สำเร็จ</th>
            <th scope="col" className="numeric" title="ค่าที่โมเดลรายงานเอง เทียบข้ามโมเดลไม่ได้">Confidence เฉลี่ย&nbsp;↑</th>
            <th scope="col" className="numeric" title="เวลาประมวลผลเฉลี่ยของผลสำเร็จล่าสุด · ต่ำดีกว่า">เวลาเฉลี่ย&nbsp;↓</th>
          </tr></thead>
          <tbody>{ordered.map((p) => {
            const row = rows.find((r) => r.pipeline_id === p.pipeline_id), status = dataStatus(row), tested = status !== "untested";
            return <tr key={p.pipeline_id} data-pipeline={p.pipeline_id} data-status={status}>
              <td data-label="Pipeline"><strong>{p.pipeline_name}</strong>{p.pipeline_id === winner && <span className="comparison-recommended"><Trophy size={12} aria-hidden="true"/> แนะนำ</span>}{!p.active && <span className="badge neutral">เก็บถาวร / ปิดใช้งาน</span>}</td>
              <td data-label="สถานะข้อมูล"><span className={`badge ${STATUS[status].tone}`}>{STATUS[status].label}</span></td>
              <td data-label="CER เฉลี่ย" className="numeric"><strong>{percent(row?.cer, 2)}</strong></td>
              <td data-label="WER เฉลี่ย" className="numeric">{percent(row?.wer, 2)}</td>
              <td data-label="Exact Match" className="numeric">{percent(row?.exact_match_rate)}</td>
              <td data-label="ประเมินแล้ว / ทดสอบ" className="numeric">{tested ? `${row!.evaluated_runs} / ${row!.tests} ชุด` : "—"}</td>
              <td data-label="รันไม่สำเร็จ" className="numeric">{tested ? row!.failed_runs : "—"}</td>
              <td data-label="Confidence เฉลี่ย" className="numeric">{percent(row?.avg_confidence)}</td>
              <td data-label="เวลาเฉลี่ย" className="numeric">{seconds(row?.avg_time_ms)}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <ul className="comparison-summary-notes" aria-label="นิยามของตัวเลขในตาราง">
        <li><Info size={13} aria-hidden="true"/> หน่วยคือผลล่าสุดต่อชุดทดสอบ · CER / WER เป็นค่าเฉลี่ยรายชุดทดสอบที่ยืนยัน Ground Truth แล้ว</li>
        <li>แต่ละ Pipeline อาจถูกทดสอบบนชุดที่ต่างกัน ให้ดูคอลัมน์ “ประเมินแล้ว / ทดสอบ” ประกอบเสมอ ตารางนี้จึงไม่ไฮไลต์ค่าต่ำสุดเป็นผู้ชนะ</li>
        <li>คำแนะนำผู้ชนะมาจากการเทียบเป็นคู่บนเอกสารชุดเดียวกัน (ขั้นต่ำ {data.minimum_documents} เอกสาร) ดูหลักฐานได้ในโหมดละเอียด</li>
        <li>Confidence เป็นค่าที่โมเดลรายงานเอง เทียบข้ามโมเดลไม่ได้ · จำนวนอ่านผิด / อ่านเกิน / อ่านขาดหาย ดูได้จาก Excel ของแต่ละชุดทดสอบและ Error Analysis ในโหมดละเอียด</li>
      </ul>
    </section>}
  </div>;
}
