import type { TestCase } from "@/types";

type Run = NonNullable<TestCase["runs"]>[number];
const marker = (snapshot: unknown): 1 | 2 =>
  snapshot && typeof snapshot === "object" && (snapshot as { contract_version?: unknown }).contract_version === 2 ? 2 : 1;

/**
 * Evaluation Contract of the stored scores of one run. Mirrors the server's
 * `MatrixService.run_contract`, so the page puts a run in the same cohort as the dashboard numbers:
 * - legacy (non-global) test: v1;
 * - whole-document evaluation: the marker of the run's `document_evaluation`;
 * - per-Field evaluation: the highest marker among its confirmed, evaluated Fields.
 * An absent marker is v1 (every record written before v2).
 */
export function runContract(test: Pick<TestCase, "workflow" | "evaluation_mode">, run: Run): 1 | 2 {
  if (test.workflow !== "global") return 1;
  if (test.evaluation_mode === "whole_document") return marker(run.document_evaluation);
  return (run.fields ?? []).some((field) => field.confirmed_at && field.evaluation && marker(field.evaluation) === 2) ? 2 : 1;
}
