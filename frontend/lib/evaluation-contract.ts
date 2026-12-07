import type { TestCase } from "@/types";

type Run = NonNullable<TestCase["runs"]>[number];
/** 1 = v1; 2 = v2, scoring revision 2 or later (sum over the confirmed correspondence groups);
 *  0 = v2 scored with the superseded revision 1: kept as stored, in no cohort until recalculated. */
export type RunContract = 0 | 1 | 2;
export const SUPERSEDED: RunContract = 0;
export const snapshotContract = (snapshot: unknown): RunContract => {
  if (!snapshot || typeof snapshot !== "object" || (snapshot as { contract_version?: unknown }).contract_version !== 2) return 1;
  const revision = (snapshot as { contract_revision?: unknown }).contract_revision;
  return typeof revision === "number" && revision >= 2 ? 2 : SUPERSEDED;
};
/** Label of the contract of a stored score, the same wording as the Excel export. */
export const contractLabel = (contract: RunContract) => contract === SUPERSEDED ? "v2 สูตรเดิม (revision 1) — ต้องคำนวณใหม่" : `v${contract}`;

/**
 * Evaluation Contract of the stored scores of one run. Mirrors the server's
 * `MatrixService.run_contract`, so the page puts a run in the same cohort as the dashboard numbers:
 * - legacy (non-global) test: v1;
 * - whole-document evaluation: the marker of the run's `document_evaluation`;
 * - per-Field evaluation: superseded if any confirmed, evaluated Field is; otherwise the highest marker.
 * An absent marker is v1 (every record written before v2).
 */
export function runContract(test: Pick<TestCase, "workflow" | "evaluation_mode">, run: Run): RunContract {
  if (test.workflow !== "global") return 1;
  if (test.evaluation_mode === "whole_document") return snapshotContract(run.document_evaluation);
  const markers = (run.fields ?? []).filter((field) => field.confirmed_at && field.evaluation).map((field) => snapshotContract(field.evaluation));
  return markers.includes(SUPERSEDED) ? SUPERSEDED : markers.includes(2) ? 2 : 1;
}
