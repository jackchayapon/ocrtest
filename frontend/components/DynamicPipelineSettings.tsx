"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Plus, Save, Settings2, X, PlugZap, Trash2 } from "lucide-react";
import { deletePipeline, getOCRModels, saveOCRModel, saveDynamicPipeline, updatePipeline, testConnection, setPipelineEnabled } from "@/lib/api";
import { Skeleton, StatusBanner, Toggle } from "@/components/ConsoleUI";
import { userError } from "@/lib/i18n/th";
import {versionLabel, pipelineModelDisplay} from "@/lib/pipeline-model-label";
import type { DynamicPipelineInput, OCRModel, PipelineConfig } from "@/types";
import ExternalPipelineEditor from "@/components/ExternalPipelineEditor";
import ManagedProviderRegistry from "@/components/ManagedProviderRegistry";
import ExternalProviderCardInfo from "@/components/ExternalProviderCardInfo";

const messageOf = (e: unknown) => e instanceof Error ? userError(e.message, (e as { status?: number }).status) : "ไม่สามารถบันทึกได้ กรุณาลองอีกครั้ง";

/** Wire shape for /definition. det_weight/rec_weight/version are INTEGRATED-call options; for
 * separate DET/REC pipelines the weight comes from the selected model rows, so the editor must
 * not resend weights hydrated from those models (BUG-02: 422 "Unsupported custom weight"). */
export function definitionPayload(form: DynamicPipelineInput): DynamicPipelineInput {
  if (form.execution_mode === "integrated") return form;
  return { ...form, version: "6", det_weight: "baseline", rec_weight: "baseline", det_version: null, rec_version: null, paddle_model_defaults: true };
}

const UNAVAILABLE: Record<string, string> = {
  provider_disabled: "Provider ปิดอยู่ · ไม่แสดงในหน้าเลือก Pipeline",
  provider_missing: "ไม่พบ Provider · ไม่แสดงในหน้าเลือก Pipeline",
};

function initial(p: PipelineConfig | undefined, models: OCRModel[]): DynamicPipelineInput {
  const selected = (kind: "det" | "rec") => {
    const existing = kind === "det" ? p?.det_model_id : p?.rec_model_id;
    if (existing) return existing;
    if (p?.execution_mode !== "integrated") return null;
    const version = p.source === "official" ? (kind === "det" ? "6" : "5") : p.integrated_options?.version;
    const weight = p.source === "official" ? "default" : (kind === "det" ? p.integrated_options?.det_weight : p.integrated_options?.rec_weight);
    return models.find(m => m.source === p.source && m.kind === kind && m.version === version && m.weight === weight)?.id || null;
  };
  const officialIntegrated = p?.source === "official";
  const det = p?.det_model || models.find(m => m.id === p?.det_model_id);
  const rec = p?.rec_model || models.find(m => m.id === p?.rec_model_id);
  const weight = (value?: string) => !value || value === "default" ? "baseline" : value;
  return { name: p?.name || "", source: p?.source === "external_api" ? "custom" : p?.source || "custom", execution_mode: officialIntegrated ? "integrated" : "det_rec",
    det_model_id: officialIntegrated ? null : selected("det"), rec_model_id: officialIntegrated ? null : selected("rec"),
    paddle_model_defaults: false,
    det_version: p?.integrated_options?.det_version || (det?.version.replace(/^v/, "") as "5" | "6") || "6", rec_version: p?.integrated_options?.rec_version || (rec?.version.replace(/^v/, "") as "5" | "6") || "5",
    version: p?.integrated_options?.version || "6", det_weight: p?.integrated_options?.det_weight || weight(det?.weight),
    rec_weight: p?.integrated_options?.rec_weight || weight(rec?.weight), enabled: p?.enabled ?? true };
}

const DEFINITION_FIELDS = ["source", "execution_mode", "det_model_id", "rec_model_id", "det_version", "rec_version", "version", "det_weight", "rec_weight"] as const;

function storedShapeLabel(p: PipelineConfig) {
  const source = p.source === "official" ? "Official" : "Custom";
  if (p.execution_mode === "rec") return `${source} · REC only`;
  if (p.execution_mode === "det_rec") return `${source} · DET → REC แยกขั้น`;
  if (p.source === "official") return p.integrated_options?.paddle_model_defaults !== false ? "Official · โมเดลตามค่า env ของ Gateway" : "Official · PaddleOCR API เดียว";
  return "Custom · Integrated OCR (เรียก API เดียว)";
}

function ModelPicker({ title, models, value, onChange, required = true }: {
  title: string; models: OCRModel[]; value: string | null; onChange: (id: string | null) => void; required?: boolean;
}) {
  const selected = models.find(m => m.id === value);
  const [chosenVersion, setChosenVersion] = useState(selected?.version || "");
  const version = selected?.version || chosenVersion;
  const versions = [...new Set(models.map(m => m.version))].sort();
  return <fieldset className="ui-fieldset">
    <legend>{title}</legend>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="field">Model version
        <select className="select" required={required || !!chosenVersion} value={version} onChange={e => { setChosenVersion(e.target.value); onChange(null); }}>
          <option value="">เลือกเวอร์ชัน</option>{versions.map(v => <option key={v} value={v}>{versionLabel(v, models[0].kind, models[0].source)}</option>)}
        </select>
      </label>
      <label className="field">Weight / โมเดล
        <select className="select" required={required || !!chosenVersion} disabled={!version} value={value || ""} onChange={e => onChange(e.target.value || null)}>
          <option value="">เลือก weight</option>{models.filter(m => m.version === version).map(m => <option key={m.id} value={m.id}>{m.name} · {m.weight}</option>)}
        </select>
      </label>
    </div>
    {!models.length && <p className="text-sm text-amber-700">ยังไม่มีโมเดลในกลุ่มนี้ เพิ่มได้ที่ “จัดการโมเดล OCR”</p>}
    {selected && <details className="ui-meta"><summary className="cursor-pointer">API ที่ใช้เรียกโมเดล</summary><code className="mt-2 block break-all text-slate-700">{selected.batch_path}</code></details>}
  </fieldset>;
}

function PipelineEditor({ pipeline, models, onSaved, onCancel }: {
  pipeline?: PipelineConfig; models: OCRModel[]; onSaved: () => void; onCancel: () => void;
}) {
  const [form, setForm] = useState(() => initial(pipeline, models));
  // What the editor showed when it opened. The form cannot represent every stored shape (an
  // integrated Custom call, REC only, Official on Gateway defaults), so opening it already
  // differs from those records. Only a selection the user actually changed may rewrite the
  // stored definition; a name or availability edit must leave the call path untouched.
  const [opened] = useState(form);
  const definitionChanged = !pipeline || DEFINITION_FIELDS.some(key => form[key] !== opened[key]);
  const storedShapeDiffers = !!pipeline && (pipeline.execution_mode !== form.execution_mode
    || (pipeline.source === "official" && pipeline.execution_mode === "integrated" && pipeline.integrated_options?.paddle_model_defaults !== false));
  const [executionSource, setExecutionSource] = useState(pipeline?.execution_mode === "external_api" ? "external" : "internal");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  function change<K extends keyof DynamicPipelineInput>(key: K, value: DynamicPipelineInput[K]) {
    setForm(f => ({ ...f, [key]: value })); setError("");
  }
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try {
      if (pipeline && !definitionChanged) await updatePipeline(pipeline.pipeline_id, { name: form.name.trim(), enabled: form.enabled });
      else await saveDynamicPipeline(definitionPayload(form), pipeline?.pipeline_id);
      onSaved();
    }
    catch (e) { setError(messageOf(e)); } finally { setBusy(false); }
  }
  const available = models.filter(m => m.source === form.source);
  function officialWeights(kind: "det" | "rec") {
    const weights = new Map(["baseline", "thai_ft_v1", "thai_ft_v2"].map(w => [w, w]));
    for (const model of available.filter(m => m.kind === kind && m.version.replace(/^v/, "") === form[`${kind}_version`] && m.weight !== "default")) {
      weights.set(model.weight, `${model.name} · ${model.weight}`);
    }
    const current = form[`${kind}_weight`];
    if (current && !weights.has(current)) weights.set(current, current);
    return [...weights];
  }
  const sourceSelector = <label className="field p-5 pb-0 sm:px-6">Pipeline execution source
    <select className="select" value={executionSource} disabled={busy} onChange={e => setExecutionSource(e.target.value)}>
      <option value="internal">โมเดลในระบบ (Internal Models)</option><option value="external">โมเดลภายนอก (External OCR API)</option>
    </select>
  </label>;
  if (executionSource === "external") return <div>{sourceSelector}<ExternalPipelineEditor pipeline={pipeline} onSaved={onSaved} onCancel={onCancel}/></div>;
  return <div>{sourceSelector}<form onSubmit={submit} data-execution-mode={form.execution_mode} data-stored-execution-mode={pipeline?.execution_mode ?? ""} data-definition-changed={definitionChanged} className="space-y-5 p-5 sm:p-6">
    <fieldset disabled={busy} className="space-y-5 min-w-0">
      <label className="field">ชื่อ Pipeline
        <input className="input" required maxLength={100} placeholder="เช่น Custom V6 · Thai FT v2" value={form.name} onChange={e => change("name", e.target.value)} />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="field">1. ประเภทโมเดล
          <select className="select" value={form.source} onChange={e => setForm(f => ({ ...f, source: e.target.value as DynamicPipelineInput["source"], execution_mode: e.target.value === "official" ? "integrated" : "det_rec", det_model_id: null, rec_model_id: null }))}>
            <option value="custom">Custom</option><option value="official">Official / Paddle</option>
          </select>
        </label>
      </div>
      {form.source === "official" && form.execution_mode === "integrated" ? <div className="space-y-4">
          {(["det", "rec"] as const).map(kind => <fieldset key={kind} className="ui-fieldset">
            <legend>{kind === "det" ? "2. Text Detection" : "3. Text Recognition"}</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="field">Model version<select className="select" required value={form[`${kind}_version`] || ""} onChange={e => setForm(f => ({...f, [`${kind}_version`]: e.target.value, [`${kind}_weight`]: "baseline"}))}>
                <option value="">เลือกเวอร์ชัน</option>{["5", "6"].map(v => <option key={v} value={v}>{versionLabel(v, kind, "official")}</option>)}
              </select></label>
              <label className="field">Weight / โมเดล
                <select className="select" required disabled={!form[`${kind}_version`]} value={form[`${kind}_weight`]} onChange={e => change(`${kind}_weight`, e.target.value)}>
                  <option value="">เลือก weight</option>{officialWeights(kind).map(([weight, label]) => <option key={weight} value={weight}>{label}</option>)}
                </select>
              </label>
            </div>
          </fieldset>)}
        <p className="break-all ui-meta font-mono">
          /api/v1/ocr-results?engine=paddle{`&det_version=${form.det_version}&rec_version=${form.rec_version}&det_model=${encodeURIComponent(form.det_weight)}&rec_model=${encodeURIComponent(form.rec_weight)}`}
        </p>
      </div> : <div className="space-y-4">
        <ModelPicker key={`det-${form.source}`} title="2. Text Detection" models={available.filter(m => m.kind === "det")} value={form.det_model_id} onChange={id => change("det_model_id", id)} required={definitionChanged} />
        <ModelPicker key={`rec-${form.source}`} title="3. Text Recognition" models={available.filter(m => m.kind === "rec")} value={form.rec_model_id} onChange={id => change("rec_model_id", id)} required={definitionChanged} />
      </div>}
      {pipeline && storedShapeDiffers && !definitionChanged && <p data-testid="stored-definition-notice" className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">Pipeline นี้บันทึกไว้แบบ <strong>{storedShapeLabel(pipeline)}</strong> · บันทึกชื่อหรือสถานะเปิดใช้งานได้โดยวิธีเรียกโมเดลไม่เปลี่ยน · หากเลือกเวอร์ชันหรือ weight ใหม่ ระบบจะบันทึกตามตัวเลือกด้านบนแทน</p>}
      {pipeline && definitionChanged && <p data-testid="definition-change-notice" role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">การบันทึกจะเปลี่ยนวิธีเรียกโมเดลตามตัวเลือกด้านบนสำหรับการรันครั้งถัดไป{storedShapeDiffers ? ` (เดิม: ${storedShapeLabel(pipeline)})` : ""} · ผล OCR ในประวัติไม่เปลี่ยน</p>}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.enabled} onChange={e => change("enabled", e.target.checked)} />เปิดใช้งานสำหรับทดสอบ OCR</label>
      {error && <p className="error-banner" role="alert" data-testid="pipeline-save-error">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="button secondary" onClick={onCancel}>ยกเลิก</button>
        <button type="submit" className="button primary"><Save size={15} />{busy ? "กำลังบันทึก…" : "บันทึก Pipeline"}</button>
      </div>
    </fieldset>
  </form></div>;
}

function DynamicCard({ pipeline, models, onSaved }: { pipeline: PipelineConfig; models: OCRModel[]; onSaved: () => void }) {
  const [confirmDelete,setConfirmDelete]=useState(false),[deleting,setDeleting]=useState(false),[deleteError,setDeleteError]=useState("");
  async function remove(){if(deleting)return;setDeleting(true);setDeleteError("");try{await deletePipeline(pipeline.pipeline_id);onSaved();}catch(e){setDeleteError(messageOf(e));}finally{setDeleting(false);}}
  const [editing, setEditing] = useState(false), [testing, setTesting] = useState(false), [message, setMessage] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  // Toggle: optimistic, rolled back on failure; one request at a time per pipeline.
  const [enabled, setEnabled] = useState(pipeline.enabled), [toggling, setToggling] = useState(false), [toggleError, setToggleError] = useState("");
  const [seenEnabled, setSeenEnabled] = useState(pipeline.enabled);
  if (seenEnabled !== pipeline.enabled) { setSeenEnabled(pipeline.enabled); setEnabled(pipeline.enabled); } // server refresh wins
  async function toggle(next: boolean) {
    if (toggling) return;
    const previous = enabled;
    setEnabled(next); setToggling(true); setToggleError(""); setStatus(null); setMessage("");
    try { const saved = await setPipelineEnabled(pipeline.pipeline_id, next); setEnabled(saved.enabled); }
    catch (e) { setEnabled(previous); setToggleError(`เปลี่ยนสถานะไม่สำเร็จ · ${messageOf(e)}`); }
    finally { setToggling(false); }
  }
  const external = pipeline.execution_mode === "external_api";
  const blocked = enabled ? (pipeline.unavailable_reason && pipeline.unavailable_reason !== "pipeline_disabled" ? UNAVAILABLE[pipeline.unavailable_reason] : "") : "";
  const ready = (status === "gateway_connected" || status === "provider_ready") && enabled && !testing;
  const statusText = !enabled ? "ปิดใช้งาน" : testing ? "กำลังทดสอบการเชื่อมต่อ…" : ready ? external ? "Provider รายงานพร้อม · ยังไม่ได้ทดสอบ OCR" : "พร้อมใช้งาน · Gateway" : status === "reachable" || status === "configuration_valid" ? "ตรวจบางส่วนแล้ว · ยังไม่ได้ทดสอบ OCR" : status ? "เชื่อมต่อไม่สำเร็จ" : "ยังไม่ได้ทดสอบการเชื่อมต่อ";
  const tone = !enabled ? "" : ready ? "success" : status && !testing ? "error" : "";
  function modelText(kind: "det" | "rec") {
    return pipelineModelDisplay(pipeline, kind).summary;
  }
  async function check() {
    setTesting(true); setMessage(""); setStatus(null);
    try { const result = await testConnection(pipeline.pipeline_id); setStatus(result.status); setMessage(result.message); }
    catch (e) { setStatus("unavailable"); setMessage(messageOf(e)); } finally { setTesting(false); }
  }
  return <section className="ui-card" data-testid="pipeline-card" data-enabled={enabled} data-effective-enabled={pipeline.effective_enabled ?? enabled}>
    <div className="ui-card-head">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2"><h3 className="break-words">{pipeline.name}</h3>
          <span className="ui-chip">{external ? "External API" : pipeline.source === "official" ? "Official" : "Custom"}</span>
          {blocked && <span className="ui-chip warning" data-testid="pipeline-unavailable">{blocked}</span>}
        </div>
        <p className="ui-meta break-all" title="Pipeline ID">{pipeline.pipeline_id}</p>
      </div>
      <Toggle checked={enabled} pending={toggling} disabled={editing || deleting} onChange={next => void toggle(next)}
        label={`เปิด/ปิด Pipeline ${pipeline.name}`} onText="เปิดใช้งานสำหรับทดสอบ OCR" offText="ปิดใช้งานสำหรับทดสอบ OCR" />
    </div>
    <div className="ui-card-body space-y-3">
      {external ? <p className="text-sm">External OCR API · {pipeline.external_provider?.provider_name || "Provider ไม่พร้อมใช้งาน"}</p> : <>
        <p className="ui-meta">Engine pipeline <code>{pipeline.source || "—"}</code></p>
        <dl className="grid gap-3 sm:grid-cols-2 text-sm">
          <div><dt className="ui-meta">Text Detection</dt><dd className="font-medium break-words">{modelText("det")}</dd></div>
          <div><dt className="ui-meta">Text Recognition</dt><dd className="font-medium break-words">{modelText("rec")}</dd></div>
        </dl></>}
      {external && <ExternalProviderCardInfo id={pipeline.external_provider?.provider_id} fingerprint={pipeline.external_provider?.fingerprint}/>}
      {toggleError && <p role="alert" className="error-banner" data-testid="pipeline-toggle-error">{toggleError}</p>}
      {message && <p role="status" className="ui-meta">{message}</p>}
    </div>
    {editing && <div className="border-t border-[var(--line)]"><PipelineEditor pipeline={{...pipeline, enabled}} models={models} onSaved={() => { setEditing(false); setStatus(null); onSaved(); }} onCancel={() => setEditing(false)} /></div>}
    <div className="ui-card-foot">
      <span role="status" className={`ui-chip ${tone}`}><span className="ui-chip-dot" />{statusText}</span>
      <div className="flex flex-wrap gap-2"><button className="button secondary small" disabled={deleting || confirmDelete || testing || editing || !enabled || toggling} onClick={() => void check()}><PlugZap size={14} />{testing ? "กำลังทดสอบ…" : external ? "Test Connection" : "ทดสอบ Gateway"}</button>
        <button className="button secondary small" disabled={testing || deleting || confirmDelete || toggling} onClick={() => setEditing(v => !v)}><Settings2 size={14} />{editing ? "ปิดการแก้ไข" : "แก้ไข"}</button>
        <button className="button secondary small text-red-700" disabled={testing||editing||deleting||toggling} onClick={()=>{setConfirmDelete(true);setDeleteError("");}} aria-label={`ลบ Pipeline ${pipeline.name}`}><Trash2 size={14}/>ลบ</button></div>
    </div>
    {confirmDelete&&<div className="border-t bg-red-50 p-5 space-y-3"><p>ลบ Pipeline “{pipeline.name}”? ผล OCR และประวัติเดิมยังอยู่ · หากต้องการซ่อนชั่วคราวให้ปิดสวิตช์แทน</p>{deleteError&&<p role="alert" className="error-banner">{deleteError}</p>}<div className="flex gap-2"><button className="button secondary" disabled={deleting} onClick={()=>setConfirmDelete(false)}>ยกเลิก</button><button className="button primary" disabled={deleting} onClick={()=>void remove()}>{deleting?"กำลังลบ…":"ยืนยันลบ Pipeline"}</button></div></div>}
  </section>;
}

function emptyModel(): Omit<OCRModel, "id"> {
  return { name: "", source: "custom", kind: "det", version: "6", weight: "baseline",
    single_path: "/api/v1/text-detections?version=6&model=baseline", batch_path: "/api/v1/text-detection-batches?version=6&model=baseline" };
}

function ModelRegistry({ models, onSaved }: { models: OCRModel[]; onSaved: () => void }) {
  const [kind, setKind] = useState<"det" | "rec">("det"), [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState(emptyModel), [busy, setBusy] = useState(false), [error, setError] = useState("");
  function edit(model?: OCRModel) {
    setError(""); setEditing(model?.id || "new");
    if (model) { const { id: _id, ...fields } = model; void _id; setForm(fields); }
    else { const fresh = emptyModel(); setForm({ ...fresh, kind, single_path: fresh.single_path.replace("detection", kind === "det" ? "detection" : "recognition"), batch_path: fresh.batch_path.replace("detection", kind === "det" ? "detection" : "recognition") }); }
  }
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try { await saveOCRModel(form, editing === "new" ? undefined : editing!); setEditing(null); onSaved(); }
    catch (e) { setError(messageOf(e)); } finally { setBusy(false); }
  }
  function pathChange(key: "single_path" | "batch_path", value: string) {
    const params = new URLSearchParams(value.split("?")[1] || "");
    setForm(f => ({ ...f, [key]: value, ...(key === "batch_path" ? {version: params.get("version") || f.version, weight: params.get("model") || params.get("weight") || "default"} : {}) }));
  }
  return <details className="ui-card p-5 sm:p-6">
    <summary className="cursor-pointer font-semibold">จัดการโมเดล OCR · เพิ่ม / แก้ไข API Path</summary>
    <div className="my-4 flex flex-wrap gap-2">
      {(["det", "rec"] as const).map(k => <button key={k} className={`button ${kind === k ? "primary" : "secondary"}`} onClick={() => setKind(k)}>{k === "det" ? "Text Detection" : "Text Recognition"}</button>)}
      <button className="button secondary ml-auto" disabled={busy} onClick={() => edit()}><Plus size={15} />เพิ่มโมเดล</button>
    </div>
    {editing && <form onSubmit={submit} className="mb-5 rounded-xl border border-indigo-100 bg-slate-50 p-4 space-y-4">
      <fieldset disabled={busy} className="space-y-4">
        <h3 className="font-semibold">{editing === "new" ? "เพิ่ม" : "แก้ไข"}โมเดล {form.kind === "det" ? "Text Detection" : "Text Recognition"}</h3>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="field">ชื่อที่แสดง<input className="input" required maxLength={100} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} /></label>
          <label className="field">ประเภท<select className="select" value={form.source} onChange={e => setForm(f => ({ ...f, source: e.target.value as OCRModel["source"] }))}><option value="custom">Custom</option><option value="official">Official</option></select></label>
          <label className="field">Version<input className="input" required maxLength={50} value={form.version} onChange={e => setForm(f => ({ ...f, version: e.target.value }))} /></label>
          <label className="field">Weight<input className="input" required maxLength={100} value={form.weight} onChange={e => setForm(f => ({ ...f, weight: e.target.value }))} /></label>
        </div>
        <label className="field">Single API Path (ไม่บังคับ)<input className="input font-mono text-xs" maxLength={500} value={form.single_path} onChange={e => pathChange("single_path", e.target.value)} /></label>
        <label className="field">Batch API Path<input className="input font-mono text-xs" required maxLength={500} value={form.batch_path} onChange={e => pathChange("batch_path", e.target.value)} /></label>
        <p className="ui-meta">มีผลกับการรันครั้งถัดไปของทุก Pipeline ที่ใช้โมเดลนี้</p>
        {error && <p className="error-banner" role="alert">{error}</p>}
        <div className="flex justify-end gap-2"><button type="button" className="button secondary" onClick={() => setEditing(null)}>ยกเลิก</button><button className="button primary" type="submit">{busy ? "กำลังบันทึก…" : "บันทึกโมเดล"}</button></div>
      </fieldset>
    </form>}
    <div className="grid gap-3 lg:grid-cols-2">{models.filter(m => m.kind === kind).map(m => <div key={m.id} className="rounded-xl border border-slate-200 bg-slate-50 p-4 flex items-center justify-between gap-4">
      <div className="min-w-0"><p className="font-medium text-sm">{m.name}</p><p className="text-xs text-slate-500">{m.source} · V{m.version} · {m.weight}</p><p className="mt-1 text-xs text-slate-400 break-all">{m.batch_path}</p></div>
      <button className="button secondary shrink-0" disabled={busy} onClick={() => edit(m)} aria-label={`แก้ไขโมเดล ${m.name}`}>แก้ไข</button>
    </div>)}</div>
  </details>;
}

export default function DynamicPipelineSettings({ pipelines, onChanged }: { pipelines: PipelineConfig[]; onChanged: () => void }) {
  const [models, setModels] = useState<OCRModel[]>([]), [creating, setCreating] = useState(false);
  const [error, setError] = useState(""), [loading, setLoading] = useState(true), [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    getOCRModels().then(data => { if (active) { setModels(data); setError(""); } }).catch(e => { if (active) setError(messageOf(e)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);
  return <div className="space-y-5">
    <ManagedProviderRegistry onChanged={onChanged}/>
    <section className="ui-card overflow-hidden">
      <div className="ui-card-head"><h2>Pipeline ({pipelines.filter(p => p.execution_mode).length})</h2>
        <button className="button primary" disabled={loading || !!error} onClick={() => setCreating(v => !v)}>{creating ? <X size={16} /> : <Plus size={16} />}{creating ? "ปิด" : "เพิ่ม Pipeline"}</button></div>
      {creating && <div className="border-t border-[var(--line)]"><PipelineEditor models={models} onSaved={() => { setCreating(false); onChanged(); }} onCancel={() => setCreating(false)} /></div>}
    </section>
    {error && <StatusBanner tone="error" onRetry={() => setRevision(v => v + 1)}>{error}</StatusBanner>}
    {loading ? <Skeleton rows={4} label="กำลังโหลดโมเดล…" /> : !error && <>
      {pipelines.filter(p => p.execution_mode).map(p => <DynamicCard key={p.pipeline_id} pipeline={p} models={models} onSaved={onChanged} />)}
      <ModelRegistry models={models} onSaved={() => { setRevision(v => v + 1); onChanged(); }} />
    </>}
  </div>;
}
