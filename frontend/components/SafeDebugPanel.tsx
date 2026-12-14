"use client";
import DebugPanel, { type DebugGroup } from "@/components/DebugPanel";
import { useDebugMode } from "@/lib/debug-mode";
import type { PipelineRun, TestCase } from "@/types";

// Field diagnostics keys that may be shown; everything else in `diagnostics` (boxes, raw
// payloads, provider responses) is never drawn here.
const FIELD_KEYS = ["failure_stage", "error_code", "http_status", "request_id", "gateway_request_id", "gateway_duration_ms",
  "processing_time_ms", "crop_width", "crop_height", "attempts", "retry_count"] as const;

/** Run, field and alignment diagnostics for the Ground Truth step. Privileged server-side
 * diagnostics still fail closed: there is no endpoint for them until authorization exists. */
export default function SafeDebugPanel({ saved, runs }: { saved: TestCase; runs: PipelineRun[] }) {
  const on = useDebugMode();
  if (!on) return null;
  const alignment = (saved.full_image_alignment ?? {}) as Record<string, { contract_version?: number; basis_counts?: Record<string, number>; confirmed_at?: string } | undefined>;
  const groups: DebugGroup[] = runs.map((run) => {
    const stored = alignment[run.id];
    const fields = run.fields ?? [];
    return {
      title: `Pipeline ${run.pipeline_id}`,
      entries: [
        { key: "run_id", label: "Run ID", value: run.id },
        { key: "status", label: "สถานะ", value: run.status },
        { key: "request_id", label: "Request ID", value: run.request_id },
        { key: "gateway_request_id", label: "Gateway request ID", value: run.gateway_request_id },
        { key: "error_code", label: "Error code", value: run.error_code },
        { key: "processing_time_ms", label: "เวลาประมวลผล (ms)", value: run.processing_time_ms },
        { key: "gateway_duration_ms", label: "เวลา Gateway (ms)", value: run.gateway_duration_ms },
        { key: "timing_semantics", label: "ความหมายของเวลา", value: run.timing_semantics },
        { key: "rec_batch_size", label: "REC ต่อคำขอ Gateway", value: run.rec_batch_size ?? undefined },
        { key: "crop_stage", label: "Crop stage", value: run.crop_stage },
        { key: "fields_success", label: "Field สำเร็จ / ทั้งหมด", value: fields.length ? `${fields.filter((f) => f.status !== "error").length}/${fields.length}` : undefined },
        { key: "alignment_contract", label: "Alignment contract", value: stored ? `v${stored.contract_version ?? 1}` : undefined },
        ...Object.entries(stored?.basis_counts ?? {}).map(([basis, count]) => ({ key: `basis_${basis}`, label: `Link basis ${basis}`, value: count })),
        ...fields.flatMap((field) => FIELD_KEYS.map((key) => ({
          key, label: `Field ${field.field_index} · ${key}`, value: field.diagnostics?.[key] as string | number | undefined,
        }))),
      ],
    };
  });
  return (
    <>
      <DebugPanel title="ผล OCR และการจัดตำแหน่ง" groups={groups} />
      <p className="text-xs text-slate-500" data-testid="debug-unavailable">
        หน้าจอนี้แสดงเฉพาะค่าที่อนุญาตไว้ และไม่แสดง log ภายในหรือ raw response ของ OCR นี่เป็นการเลือกแสดงผลของหน้าจอเท่านั้น: API ยังไม่มีการยืนยันตัวตนและตรวจสิทธิ์ และยังส่ง raw response มากับข้อมูล Test Case เหมือนเดิม ไม่ว่าจะเปิดหรือปิด Debug Mode
      </p>
    </>
  );
}
