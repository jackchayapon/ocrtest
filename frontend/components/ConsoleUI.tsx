import Link from "next/link";
import { FileSearch, Loader2, SlidersHorizontal } from "lucide-react";
import type { ReactNode } from "react";
import type { Category, PipelineConfig, QueryFilters, TestCase } from "@/types";
import { categoryLabel, pipelineLabel } from "@/lib/i18n/th";
export function PageHeader({
  title,
  description,
  actions,
  back,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  back?: { href: string; label: string };
}) {
  return (
    <header className="page-heading console-heading">
      <div>
        {back && (
          <Link className="mini-link" href={back.href}>
            ← {back.label}
          </Link>
        )}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}
export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state console-empty">
      <FileSearch size={28} aria-hidden="true" />
      <h2>{title}</h2>
      {description && <p>{description}</p>}
      {action}
    </div>
  );
}
/** Initial content loading: placeholder bars shaped like the content, not a spinner. */
export function Skeleton({ label = "กำลังโหลด…", rows = 3, className = "" }: { label?: string; rows?: number; className?: string }) {
  return (
    <div className={`ui-skeleton ${className}`} role="status" aria-busy="true">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => <span key={index} className="ui-skeleton-bar" style={{ width: `${92 - (index % 3) * 18}%` }} />)}
    </div>
  );
}
/** One banner for error / success / info feedback; errors can offer a retry. */
export function StatusBanner({ tone, children, onRetry, retryLabel = "ลองใหม่", testId }: {
  tone: "error" | "success" | "info"; children: ReactNode; onRetry?: () => void; retryLabel?: string; testId?: string;
}) {
  const className = tone === "error" ? "error-banner" : tone === "success" ? "success-banner" : "notice-banner";
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`${className} ui-banner`} data-testid={testId}>
      <span>{children}</span>
      {onRetry && <button type="button" className="button small secondary" onClick={onRetry}>{retryLabel}</button>}
    </div>
  );
}
/** Accessible ON/OFF switch. `pending` blocks repeated requests and shows progress. */
export function Toggle({ checked, onChange, label, pending = false, disabled = false, onText = "เปิด", offText = "ปิด" }: {
  checked: boolean; onChange: (next: boolean) => void; label: string; pending?: boolean; disabled?: boolean; onText?: string; offText?: string;
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} aria-busy={pending || undefined}
      disabled={disabled || pending} data-pending={pending || undefined} className="ui-switch"
      onClick={() => onChange(!checked)}>
      <span className="ui-switch-track" aria-hidden="true"><span className="ui-switch-thumb" /></span>
      <span className="ui-switch-text">{pending ? "กำลังบันทึก…" : checked ? onText : offText}</span>
    </button>
  );
}
export function LoadingState({ label }: { label: string }) {
  return (
    <div className="loading-state" role="status">
      <Loader2 size={18} className="busy-spinner" />
      {label}
    </div>
  );
}
export function FilterBar({
  count,
  onClear,
  children,
}: {
  count: number;
  onClear: () => void;
  children: ReactNode;
}) {
  return (
    <section className="panel console-filters" aria-label="ตัวกรอง">
      <div className="filter-heading">
        <span>
          <SlidersHorizontal size={16} /> ตัวกรอง{" "}
          {count > 0 && <span className="badge">{count}</span>}
        </span>
        <button
          className="button small ghost"
          disabled={!count}
          onClick={onClear}
        >
          ล้างตัวกรอง
        </button>
      </div>
      <div className="filter-fields">{children}</div>
    </section>
  );
}
export function DatasetFilters({
  value,
  categories,
  pipelines,
  onChange,
}: {
  value: QueryFilters;
  categories: Category[];
  pipelines?: PipelineConfig[];
  onChange: (key: keyof QueryFilters, value: string) => void;
}) {
  return (
    <>
      <label className="field">
        ประเภทข้อมูล
        <select
          aria-label="ประเภทข้อมูล"
          className="select"
          value={value.category || ""}
          onChange={(e) => onChange("category", e.target.value)}
        >
          <option value="">ทุกประเภทข้อมูล</option>
          {categories.map((c) => (
            <option key={c.id} value={c.code}>
              {categoryLabel(c)}
            </option>
          ))}
        </select>
      </label>
      {pipelines && (
        <label className="field">
          Pipeline
          <select
            aria-label="Pipeline"
            className="select"
            value={value.pipeline || ""}
            onChange={(e) => onChange("pipeline", e.target.value)}
          >
            <option value="">ทุก Pipeline</option>
            {pipelines.map((p) => (
              <option key={p.pipeline_id} value={p.pipeline_id}>
                {pipelineLabel(p.pipeline_id, p.name)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        ตั้งแต่วันที่
        <input
          className="input"
          type="date"
          value={value.date_from || ""}
          onChange={(e) => onChange("date_from", e.target.value)}
        />
      </label>
      <label className="field">
        ถึงวันที่
        <input
          className="input"
          type="date"
          min={value.date_from}
          value={value.date_to || ""}
          onChange={(e) => onChange("date_to", e.target.value)}
        />
      </label>
    </>
  );
}
export function caseState(record: TestCase) {
  if(record.history_status){
    const states: Record<string,{label:string;tone:string;code:string}>={
      pending:{label:"รอดำเนินการ",tone:"neutral",code:"pending"},
      error:{label:"ผิดพลาด",tone:"error",code:"error"},
      partial:{label:"บาง Pipeline ผิดพลาด",tone:"warning",code:"partial"},
      no_gt:{label:"รอ Ground Truth",tone:"warning",code:"no_gt"},
      success:{label:"สำเร็จ",tone:"success",code:"success"},
    };
    if(states[record.history_status])return states[record.history_status];
  }
  const latest = Object.values(
    Object.fromEntries(record.runs.map((r) => [r.pipeline_id, r])),
  );
  if (!latest.length)
    return { label: "รอดำเนินการ", tone: "neutral", code: "pending" };
  const failures = latest.filter((r) => r.status === "error").length;
  if (failures)
    return {
      label: failures === latest.length ? "ผิดพลาด" : "บาง Pipeline ผิดพลาด",
      tone: failures === latest.length ? "error" : "warning",
      code: failures === latest.length ? "error" : "partial",
    };
    if (record.ground_truth_raw === null && !latest.some(r=>r.document_evaluation||r.fields?.some(f=>f.evaluation)))
    return { label: "รอ Ground Truth", tone: "warning", code: "no_gt" };
  return { label: "สำเร็จ", tone: "success", code: "success" };
}
export function CaseStatus({ record }: { record: TestCase }) {
  const s = caseState(record);
  return <span className={`badge ${s.tone}`}>{s.label}</span>;
}
export function Stat({
  label,
  value,
  note,
}: {
  label: string;
  value: ReactNode;
  note?: string;
}) {
  return (
    <div className="stat-card">
      <span>{label}</span>
      <strong>{value}</strong>
      {note && <p>{note}</p>}
    </div>
  );
}
