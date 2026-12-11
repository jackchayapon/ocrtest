import { SUPERSEDED, snapshotContract } from "@/lib/evaluation-contract";
import type { ContractMarkers } from "@/types";

const pct = (n: number | null | undefined) => (n == null ? "—" : `${(n * 100).toFixed(2)}%`);
type Scored = ContractMarkers & { character_edits?: number; gt_characters?: number };

/**
 * What an Evaluation Contract v2 score is, next to the score itself.
 * - current revision: the score is the sum over the confirmed correspondence groups; the
 *   text-sequence comparison of the whole document is shown under its own name, never as the score;
 * - superseded revision 1: the stored number is shown as stored and marked for recalculation.
 * A v1 score (no marker) gets no note: nothing about v1 changes.
 */
export default function ContractScoreNote({ evaluation }: { evaluation: Scored }) {
  const contract = snapshotContract(evaluation);
  if (contract === 1) return null;
  if (contract === SUPERSEDED)
    return <p role="status" data-testid="v2-superseded" className="mt-2 rounded border border-amber-400 bg-amber-50 p-2 text-xs text-amber-900">
      คะแนนนี้คำนวณด้วย Evaluation Contract v2 สูตรเดิม (revision 1) ซึ่งเทียบข้อความทั้งเอกสารเป็นสายเดียว ไม่ได้รวมคะแนนตามกลุ่มที่จับคู่ — กดยืนยันคำนวณอีกครั้งเพื่อคำนวณใหม่ ผลนี้ไม่ถูกนับในสถิติจนกว่าจะคำนวณใหม่</p>;
  const sequence = evaluation.sequence_metrics;
  return <div data-testid="v2-score-note" className="mt-2 space-y-1 text-xs text-slate-600">
    <p>Evaluation Contract v2 · คะแนนรวมตามกลุ่มที่จับคู่{evaluation.gt_characters != null && <> ({evaluation.character_edits} ข้อผิดพลาด ÷ {evaluation.gt_characters} อักขระ GT)</>}</p>
    {sequence && <p data-testid="v2-sequence-metrics">เทียบลำดับข้อความทั้งเอกสาร (ไม่ใช้การจับคู่ · ไม่ใช่คะแนนหลัก): CER {pct(sequence.cer)} · WER {pct(sequence.wer)}</p>}
  </div>;
}
