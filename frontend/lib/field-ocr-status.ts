/**
 * OCR status of one Field across the latest run of each Pipeline (A-7).
 *
 * - "success":    every Pipeline that returned this Field read it.
 * - "partial":    at least one Pipeline read it and at least one failed on it.
 * - "failed_all": every latest run returned a result for this Field and all of them failed.
 * - "unresolved": no Pipeline read it yet, but some have not returned it (still running,
 *                 stopped part-way, cancelled or missing). Not a failure.
 * - "none":       no OCR run includes this Field.
 *
 * Only "failed_all" is marked "OCR error" on the canvas. A missing, pending or cancelled
 * result is never counted as a failure, so a Field is not called failed everywhere while some
 * Pipeline has not answered for it.
 */
export type FieldOcrStatus = "success" | "partial" | "failed_all" | "unresolved" | "none";
type RunFields = { status?: string | null; fields?: { global_field_id?: string | null; status?: string | null }[] | null };

export function fieldOcrStatus(runs: RunFields[], fieldId: string): FieldOcrStatus {
  if (!runs.length) return "none";
  let ok = 0, failed = 0, unresolved = 0;
  for (const run of runs) {
    const result = (run.fields ?? []).find((f) => f.global_field_id === fieldId);
    if (!result) unresolved++;
    else if (result.status === "error") failed++;
    else if (result.status === "success" || result.status == null) ok++;
    else unresolved++; // any other or future per-Field state is not a confirmed outcome
  }
  if (ok) return failed ? "partial" : "success";
  if (failed && !unresolved) return "failed_all";
  return failed || unresolved ? "unresolved" : "none";
}
