"use client";
import { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import * as api from "@/lib/api";
import type { DocumentType, PipelineConfig } from "@/types";
import { pipelineLabel, userError } from "@/lib/i18n/th";
import { EmptyState, LoadingState, PageHeader } from "@/components/ConsoleUI";
import DebugPanel from "@/components/DebugPanel";

// REQ-12: confidence versus independently measured correctness. Read-only: nothing here approves
// a result or changes Ground Truth. Each population (pipeline × unit of observation × document type) is shown
// on its own; scores from different pipelines are never put on one scale.
const pct = (v: number | null | undefined) => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
// max_cer only applies to the "CER at most" definition.
const queryOf = (f: Record<string, string>) =>
  new URLSearchParams(Object.entries(f).filter(([k, v]) => v && !(k === "max_cer" && f.correctness !== "cer_at_most")));
const LEVEL: Record<string, string> = { field: "ราย Field", result: "ทั้งผลลัพธ์" };
// The unit of observation of a population. A server that does not send it gets the level's name.
const UNIT: Record<string, string> = { field: "ราย Field", full_image_field: "Field เดียวทั้งหน้า (ส่งรูปเต็ม)", document: "ทั้งเอกสาร", roi: "ROI เดียว (แบบเดิม)" };

function Reliability({ bins }: { bins: api.CalibrationBin[] }) {
  const used = bins.filter((b) => b.count > 0 && b.mean_confidence != null && b.accuracy != null);
  const max = Math.max(1, ...used.map((b) => b.count));
  const x = (v: number) => 30 + v * 200, y = (v: number) => 210 - v * 200;
  return (
    <svg viewBox="0 0 240 240" className="calibration-diagram" role="img" data-testid="reliability-diagram"
      aria-label={`แผนภาพความน่าเชื่อถือ ${used.length} ช่วงที่มีข้อมูล: แกนนอนคะแนนเฉลี่ย แกนตั้งสัดส่วนที่ถูก`}>
      <rect x="30" y="10" width="200" height="200" fill="#f8fafc" stroke="#cbd5e1" />
      <line x1={x(0)} y1={y(0)} x2={x(1)} y2={y(1)} stroke="#94a3b8" strokeDasharray="4 4" />
      {[0, 0.5, 1].map((t) => <g key={t}><text x={x(t)} y="226" fontSize="10" textAnchor="middle" fill="#475569">{t}</text>
        <text x="24" y={y(t) + 3} fontSize="10" textAnchor="end" fill="#475569">{t}</text></g>)}
      {used.map((b) => <circle key={b.lower} cx={x(b.mean_confidence!)} cy={y(b.accuracy!)} r={3 + 6 * Math.sqrt(b.count / max)}
        fill="#2563eb" fillOpacity="0.55" stroke="#1d4ed8"><title>{`${b.lower.toFixed(1)}–${b.upper.toFixed(1)}: ${b.count} ตัวอย่าง, ถูก ${pct(b.accuracy)}`}</title></circle>)}
      <text x="130" y="238" fontSize="10" textAnchor="middle" fill="#334155">คะแนนเฉลี่ยในช่วง</text>
    </svg>
  );
}

function Population({ p, threshold, typeName }: { p: api.CalibrationPopulation; threshold: number; typeName: string }) {
  const q = p.quadrants;
  return (
    <article className="panel panel-body calibration-population" data-testid="calibration-population" data-established={p.established} data-unit={p.unit}>
      <header className="calibration-head">
        <h2>{pipelineLabel(p.pipeline_id, p.pipeline_name)} · {(p.unit && UNIT[p.unit]) ?? LEVEL[p.level]} · {typeName}</h2>
        <span className={`calibration-status ${p.established ? "ok" : "descriptive"}`} data-testid="calibration-status">
          {p.established ? "ข้อมูลพอสำหรับดูรูปแบบ" : "เชิงพรรณนาเท่านั้น — ยังสรุปการ calibrate ไม่ได้"}
        </span>
      </header>
      <p className="calibration-kind">{p.confidence_kind}{p.unit_label && <> · <span data-testid="calibration-unit">{p.unit_label}</span></>}</p>
      {!p.established && <ul className="calibration-reasons">{p.not_established_reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
      <p data-testid="calibration-counts">ตัวอย่าง {p.samples} · มีคะแนน {p.with_confidence} · <strong>ไม่มีคะแนน {p.without_confidence}</strong>{p.without_confidence_reasons && p.without_confidence_reasons.invalid > 0 && <span data-testid="calibration-invalid"> [ไม่ได้ส่งมา {p.without_confidence_reasons.missing} · ค่าไม่อยู่ในช่วง 0–1 {p.without_confidence_reasons.invalid}]</span>} (ไม่นับในการวิเคราะห์ ไม่สร้างคะแนนแทน) · ถูก {p.correct} · ผิด {p.incorrect}</p>
      {p.with_confidence > 0 && <>
        <table className="calibration-quadrants" data-testid="calibration-quadrants">
          <caption>เกณฑ์ {threshold.toFixed(2)}: คะแนน ≥ เกณฑ์ = ความเชื่อมั่นสูง</caption>
          <thead><tr><th scope="col"></th><th scope="col">ถูก</th><th scope="col">ผิด</th></tr></thead>
          <tbody>
            <tr><th scope="row">ความเชื่อมั่นสูง</th><td>{q.hc_correct}</td><td className={q.hc_incorrect ? "risk" : undefined}>{q.hc_incorrect}</td></tr>
            <tr><th scope="row">ความเชื่อมั่นต่ำ</th><td>{q.lc_correct}</td><td>{q.lc_incorrect}</td></tr>
          </tbody>
        </table>
        <dl className="calibration-metrics">
          <div><dt>ผิดทั้งที่ความเชื่อมั่นสูง</dt><dd data-testid="hc-error-rate">{pct(p.high_confidence_error_rate)} ({q.hc_incorrect}/{p.auto_accepted})</dd></div>
          <div><dt>ต้องให้คนตรวจ (ต่ำกว่าเกณฑ์)</dt><dd>{p.review_workload} รายการ · {pct(p.review_coverage)}</dd></div>
          <div><dt>คะแนนเฉลี่ย · สัดส่วนที่ถูก</dt><dd>{p.mean_confidence?.toFixed(3) ?? "—"} · {pct(p.accuracy)}</dd></div>
        </dl>
        <div className="calibration-diagram-row">
          <Reliability bins={p.bins} />
          <table className="calibration-bins">
            <caption>ช่วงคะแนน (เชิงพรรณนา; เส้นประคือจุดที่คะแนนเท่ากับสัดส่วนที่ถูก ใช้เทียบเท่านั้น)</caption>
            <thead><tr><th scope="col">ช่วง</th><th scope="col">จำนวน</th><th scope="col">คะแนนเฉลี่ย</th><th scope="col">ถูก</th></tr></thead>
            <tbody>{p.bins.filter((b) => b.count).map((b) => <tr key={b.lower}><td>{b.lower.toFixed(1)}–{b.upper.toFixed(1)}</td><td>{b.count}</td><td>{b.mean_confidence?.toFixed(3)}</td><td>{pct(b.accuracy)}</td></tr>)}</tbody>
          </table>
        </div>
        <details>
          <summary>ความเสี่ยงเทียบสัดส่วนที่ยอมรับอัตโนมัติ (ทุกเกณฑ์)</summary>
          <table className="calibration-bins" data-testid="risk-coverage">
            <thead><tr><th scope="col">เกณฑ์</th><th scope="col">ยอมรับ</th><th scope="col">สัดส่วนที่ยอมรับ</th><th scope="col">ผิดในส่วนที่ยอมรับ</th></tr></thead>
            <tbody>{p.risk_coverage.map((r) => <tr key={r.threshold}><td>{r.threshold.toFixed(2)}</td><td>{r.accepted}</td><td>{pct(r.coverage)}</td><td>{pct(r.risk)}</td></tr>)}</tbody>
          </table>
        </details>
        {p.held_out_policy && <div className="calibration-policy" data-testid="held-out-policy">
          <h3>เกณฑ์จากข้อมูลครึ่งหนึ่ง ตรวจกับอีกครึ่ง (แยกตามชุดทดสอบ)</h3>
          {p.held_out_policy.threshold == null
            ? <p>ไม่มีผล: {p.held_out_policy.reason} (ครึ่งเลือกเกณฑ์ {p.held_out_policy.selection_count} · ครึ่งตรวจ {p.held_out_policy.evaluation_count})</p>
            : <p>เป้าหมายความเสี่ยง {pct(p.held_out_policy.target_risk)} → เกณฑ์ {p.held_out_policy.threshold.toFixed(2)} · ในครึ่งที่ไม่ได้ใช้เลือก: ยอมรับ {p.held_out_policy.evaluation_accepted}/{p.held_out_policy.evaluation_count} ({pct(p.held_out_policy.evaluation_coverage)}), ผิด {pct(p.held_out_policy.evaluation_risk)}</p>}
        </div>}
      </>}
    </article>
  );
}

function Calibration() {
  const params = useSearchParams();
  const [filters, setFilters] = useState<Record<string, string>>({
    pipeline: params.get("pipeline") ?? "", level: "", unit: "", contract_version: params.get("contract_version") ?? "1",
    document_type_id: "", threshold: "0.9", correctness: "exact", max_cer: "0.05", target_risk: "",
  });
  const [applied, setApplied] = useState(filters);
  const [pipelines, setPipelines] = useState<PipelineConfig[]>([]);
  const [types, setTypes] = useState<DocumentType[]>([]);
  const [data, setData] = useState<api.CalibrationReport | null>(null);
  // Loading is derived: the request that finished last is compared with the filters in use.
  const [settled, setSettled] = useState<{ key: string; error: string } | null>(null);
  const [timing, setTiming] = useState<{ ms: number; status: string } | null>(null);
  // Typing a threshold does not send a request per keystroke.
  useEffect(() => { const t = setTimeout(() => setApplied(filters), 400); return () => clearTimeout(t); }, [filters]);
  useEffect(() => {
    void Promise.all([api.getPipelines(), api.getDocumentTypes()]).then(([p, t]) => { setPipelines(p); setTypes(t); }, () => undefined);
  }, []);
  useEffect(() => {
    let active = true;
    const query = queryOf(applied);
    const started = performance.now();
    const key = query.toString();
    api.getCalibration(query).then((value) => {
      if (!Array.isArray(value?.populations)) throw new Error("ข้อมูลจาก server ไม่อยู่ในรูปแบบที่หน้านี้รู้จัก");
      return value;
    }).then((value) => {
      if (!active) return;
      setData(value); setSettled({ key, error: "" }); setTiming({ ms: Math.round(performance.now() - started), status: "ok" });
    }, (e: unknown) => {
      if (!active) return;
      setTiming({ ms: Math.round(performance.now() - started), status: e instanceof api.APIError ? `http_${e.status}` : "network_error" });
      setSettled({ key, error: userError(e instanceof Error ? e.message : "โหลดข้อมูลไม่สำเร็จ") });
    });
    return () => { active = false; };
  }, [applied]);
  const typeName = useMemo(() => (id: string | null) => (id ? types.find((t) => t.id === id)?.name ?? "ประเภทที่ไม่ใช้แล้ว" : "ไม่ระบุประเภท"), [types]);
  const appliedKey = queryOf(applied).toString();
  const loading = settled?.key !== appliedKey, error = loading ? "" : settled?.error ?? "";
  const change = (key: string, value: string) => setFilters((old) => ({ ...old, [key]: value }));
  return (
    <div className="page-stack">
      <PageHeader title="ความเชื่อมั่นเทียบความถูกต้อง" description="คะแนนความเชื่อมั่นที่ OCR ส่งมาบอกความถูกต้องได้แค่ไหน · แยกตาม Pipeline ระดับคะแนน และประเภทเอกสาร"
        actions={<Link className="button secondary" href="/matrix?mode=detailed">กลับไปหน้าเปรียบเทียบ</Link>} />
      <DebugPanel title="Calibration request" groups={timing ? [{ title: "GET /api/analytics/calibration", entries: [
        { key: "elapsed_ms", label: "เวลาตอบกลับที่ browser วัด (ms)", value: timing.ms },
        { key: "api_status", label: "ผลการเรียก API", value: timing.status },
        { key: "populations", label: "จำนวนกลุ่ม", value: data?.populations.length ?? 0 },
      ] }] : []} />
      <section className="panel panel-body calibration-notes" data-testid="calibration-notes">
        <p><strong>คะแนนนี้ไม่ใช่ความน่าจะเป็น</strong> — {data?.calibration_metrics_note ?? "ไม่คำนวณ ECE/Brier"} · คะแนนของต่าง Pipeline เทียบกันตรง ๆ ไม่ได้</p>
        <p>หน้านี้อ่านอย่างเดียว: ไม่อนุมัติผล OCR และไม่แก้ Ground Truth ตามคะแนน · ผลมาจากข้อมูลในระบบนี้เท่านั้น ข้อมูลสังเคราะห์ไม่ใช่หลักฐานระดับ production</p>
      </section>
      <section className="panel panel-body">
        <div className="flex flex-wrap gap-3">
          <label>Pipeline<select className="select" value={filters.pipeline} onChange={(e) => change("pipeline", e.target.value)}>
            <option value="">ทั้งหมด (แยกกลุ่มต่อ Pipeline)</option>
            {pipelines.map((p) => <option key={p.pipeline_id} value={p.pipeline_id}>{pipelineLabel(p.pipeline_id, p.name)}</option>)}
          </select></label>
          <label>ระดับคะแนน<select className="select" value={filters.level} onChange={(e) => change("level", e.target.value)}>
            <option value="">ทุกระดับ (แยกกลุ่ม)</option><option value="field">ราย Field</option><option value="result">ทั้งผลลัพธ์</option>
          </select></label>
          <label>หน่วยตัวอย่าง<select className="select" value={filters.unit} onChange={(e) => change("unit", e.target.value)}>
            <option value="">ทุกหน่วย (แยกกลุ่ม)</option>{Object.entries(UNIT).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select></label>
          <label>ประเภทเอกสาร<select className="select" value={filters.document_type_id} onChange={(e) => change("document_type_id", e.target.value)}>
            <option value="">ทุกประเภท (แยกกลุ่ม)</option>{types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select></label>
          <label>สัญญาการประเมิน<select className="select" value={filters.contract_version} onChange={(e) => change("contract_version", e.target.value)}>
            <option value="1">v1</option><option value="2">v2</option>
          </select></label>
          <label>เกณฑ์ความเชื่อมั่นสูง<input className="input" type="number" min={0} max={1} step={0.01} value={filters.threshold} onChange={(e) => change("threshold", e.target.value)} /></label>
          <label>นิยาม “ถูก”<select className="select" value={filters.correctness} onChange={(e) => change("correctness", e.target.value)}>
            <option value="exact">ตรงทุกตัวอักษร (CER = 0)</option><option value="cer_at_most">CER ไม่เกินค่าที่กำหนด</option>
          </select></label>
          {filters.correctness === "cer_at_most" && <label>CER สูงสุด<input className="input" type="number" min={0} max={1} step={0.01} value={filters.max_cer} onChange={(e) => change("max_cer", e.target.value)} /></label>}
          <label>เป้าหมายความเสี่ยง (ไม่บังคับ)<input className="input" type="number" min={0} max={1} step={0.01} placeholder="เช่น 0.02" value={filters.target_risk} onChange={(e) => change("target_risk", e.target.value)} /></label>
        </div>
        <p className="text-xs text-slate-500">เกณฑ์ 0.90 เป็นแค่ค่าเริ่มต้นสำหรับสำรวจ ไม่ใช่ค่าที่แนะนำ · สรุปรูปแบบได้เมื่อกลุ่มมีคะแนนอย่างน้อย {data?.minimums.samples ?? 100} รายการ และมีทั้งถูกและผิดอย่างละ {data?.minimums.per_class ?? 10} รายการ</p>
      </section>
      {error && <div className="error-banner" role="alert">{error}</div>}
      {loading && !data ? <LoadingState label="กำลังโหลดการวิเคราะห์ความเชื่อมั่น…" /> : data && !data.populations.length
        ? <EmptyState title="ยังไม่มีผลที่มีทั้งคะแนนและผลประเมิน" description="ต้องมีผล OCR ที่ยืนยัน Ground Truth และคำนวณผลประเมินแล้วในสัญญาการประเมินที่เลือก" />
        : <div className="calibration-list" aria-busy={loading}>{data?.populations.map((p) => data && <Population key={`${p.pipeline_id}:${p.level}:${p.unit ?? ""}:${p.document_type_id}`} p={p} threshold={data.threshold} typeName={typeName(p.document_type_id)} />)}</div>}
    </div>
  );
}

export default function CalibrationPage() {
  return <Suspense fallback={<LoadingState label="กำลังโหลด…" />}><Calibration /></Suspense>;
}
