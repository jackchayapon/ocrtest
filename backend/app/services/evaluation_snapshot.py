"""Compact evaluation snapshots: persist decisions and metrics, never copies of text.

A persisted whole-document or per-field evaluation snapshot must not duplicate OCR or
Ground Truth text. Every text it was computed from stays recoverable from its source row
for as long as the snapshot exists, because each writer that changes a source also clears
the snapshot:

* OCR text: runs and their fields are immutable once written.
* Ground Truth: saving a different document or field GT clears the dependent evaluation.
* Full-image correspondence: saving or clearing an alignment clears the run's evaluations.
* Layout: immutable after the first OCR run.

Snapshots written before this contract (commits f0eab16..fd5e43c) carry their own
``prediction`` / ``ground_truth_raw`` / ``line_confidences`` / ``source_ground_truth``
copies. They are read as stored and are never rewritten.
"""
from app.services.global_order import canonical_document_text

# Keys that must never be persisted in a new snapshot (copies of source text).
TEXT_KEYS = frozenset({"prediction", "ground_truth_raw", "line_confidences", "source_ground_truth"})


def run_alignment(alignments, run_id):
    """Confirmed full-image correspondence for one run, or None."""
    return (alignments or {}).get(str(run_id))


def contract_version(alignment):
    """Evaluation contract of a confirmed correspondence. Absent marker = v1 (every record written
    before v2 existed), so historical snapshots keep their meaning without being rewritten."""
    return 2 if isinstance(alignment, dict) and alignment.get("contract_version") == 2 else 1


def snapshot_contract_version(snapshot):
    return 2 if snapshot and snapshot.get("contract_version") == 2 else 1


def document_snapshot(comparison, *, aligned, field_ids, evaluated_at):
    """Whole-document snapshot to persist: metrics plus the facts needed to re-derive text.
    ``aligned`` is the confirmed alignment (or None). The ``contract_version`` key is written
    only for v2, so a v1 snapshot is byte-for-byte what v1 always wrote."""
    snapshot = {**comparison, "alignment_applied": bool(aligned), "mode": "whole_document",
                "global_field_ids": field_ids, "evaluated_at": evaluated_at}
    if contract_version(aligned) == 2:
        snapshot["contract_version"] = 2
    return snapshot


def field_snapshot(comparison, *, aligned, field_id, evaluated_at):
    """Per-field snapshot to persist. ``alignment_applied`` is present only when true."""
    snapshot = {**comparison, "mode": "per_field", "global_field_id": field_id, "evaluated_at": evaluated_at}
    if aligned:
        snapshot["alignment_applied"] = True
    if contract_version(aligned) == 2:
        snapshot["contract_version"] = 2
    return snapshot


def document_texts(snapshot, alignment, fallback_prediction, fallback_reference):
    """(prediction, reference, line_confidences) a whole-document snapshot was computed from.

    ``fallback_prediction`` may be a callable so the canonical text is built only when needed.
    """
    aligned = alignment if snapshot.get("alignment_applied") else None
    if "prediction" in snapshot:  # historical self-contained snapshot
        prediction = snapshot["prediction"]
    elif aligned is not None:
        prediction = aligned["prediction"]
    else:
        prediction = fallback_prediction() if callable(fallback_prediction) else fallback_prediction
    if "ground_truth_raw" in snapshot:
        reference = snapshot["ground_truth_raw"]
    elif aligned is not None:
        reference = aligned["ground_truth_raw"]
    else:
        reference = fallback_reference
    if "line_confidences" in snapshot:
        confidences = snapshot["line_confidences"]
    else:
        confidences = aligned.get("line_confidences") if aligned is not None else None
    return prediction, reference, confidences


def canonical_prediction(case, run):
    return lambda: canonical_document_text(case.global_fields, run.fields)


def field_uses_alignment(evaluation):
    """True when the per-field snapshot was scored against the aligned reference stored on
    the prediction row (historical marker: ``source_ground_truth``)."""
    return bool(evaluation) and ("source_ground_truth" in evaluation or bool(evaluation.get("alignment_applied")))


def field_prediction(evaluation, alignment, ocr_text):
    """Prediction text a per-field snapshot was computed from."""
    if evaluation and "prediction" in evaluation:  # historical self-contained snapshot
        return evaluation["prediction"]
    if evaluation and evaluation.get("alignment_applied") and alignment is not None:
        return alignment["prediction"]
    return ocr_text
