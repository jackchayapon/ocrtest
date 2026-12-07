"""Compact evaluation snapshots: persist decisions and metrics, not copies of source text.

A persisted whole-document or per-field evaluation snapshot of an evaluation without a confirmed
correspondence does not duplicate OCR or Ground Truth text. Every text it was computed from stays
recoverable from its source row for as long as the snapshot exists, because each writer that
changes a source also clears the snapshot:

* OCR text: runs and their fields are immutable once written.
* Ground Truth: saving a different document or field GT clears the dependent evaluation.
* Full-image correspondence: saving or clearing an alignment clears the run's evaluations.
* Layout: immutable after the first OCR run.

Snapshots written before this contract (commits f0eab16..fd5e43c) carry their own
``prediction`` / ``ground_truth_raw`` / ``line_confidences`` / ``source_ground_truth``
copies. They are read as stored and are never rewritten.

Rollback compatibility (one release): a snapshot scored through a confirmed full-image
correspondence still carries the copies the release before V3 (fd5e43c) wrote for it. That release
reads ``snapshot["prediction"]`` of every aligned snapshot and answers 500 without it. The copies
are the texts of the confirmed correspondence, so every reader here returns the same values with
or without them. See docs/rollback-v3.md; remove once a rollback to fd5e43c is no longer supported.
"""
from app.services.correspondence_scoring import SCORING_REVISION, alignment_pairs, grouped_compact
from app.services.field_service import compact_comparison
from app.services.global_order import canonical_document_text

# Evaluation Contract of a stored evaluation, as used for analytics cohorts.
SUPERSEDED = 0  # v2 scored with scoring revision 1: kept as stored, in no cohort until recalculated

# Copies of source text. Never persisted in a new snapshot of an evaluation without a confirmed
# correspondence; an aligned snapshot carries them for rollback compatibility (module docstring).
TEXT_KEYS = frozenset({"prediction", "ground_truth_raw", "line_confidences", "source_ground_truth"})


def run_alignment(alignments, run_id):
    """Confirmed full-image correspondence for one run, or None."""
    return (alignments or {}).get(str(run_id))


def contract_version(alignment):
    """Evaluation contract of a confirmed correspondence. Absent marker = v1 (every record written
    before v2 existed), so historical snapshots keep their meaning without being rewritten."""
    return 2 if isinstance(alignment, dict) and alignment.get("contract_version") == 2 else 1


def grouped(snapshot):
    """True when the stored scores are sums over the confirmed correspondence groups (v2,
    scoring revision 2). A v2 snapshot without the revision marker holds revision 1 scores."""
    return bool(snapshot) and snapshot.get("contract_version") == 2 and snapshot.get("contract_revision", 1) >= SCORING_REVISION


def snapshot_contract_version(snapshot):
    """1 (no marker), 2 (v2, current scoring revision) or ``SUPERSEDED`` (v2, revision 1)."""
    if not snapshot or snapshot.get("contract_version") != 2:
        return 1
    return 2 if grouped(snapshot) else SUPERSEDED


def run_contract_version(versions):
    """Contract of several stored evaluations of one run: a superseded one decides, then v2."""
    versions = list(versions)
    return SUPERSEDED if SUPERSEDED in versions else max([1] + versions)


def score(aligned, prediction, reference, *, sequence):
    """Metrics of one evaluation. v1 (and no correspondence): one comparison of the two texts.
    v2: the sum over the confirmed correspondence groups, with the text-sequence comparison of
    ``sequence`` (stored OCR order against the document GT, no correspondence) kept beside it as a
    separately named metric. Returns (comparison, per-group comparisons or None)."""
    if contract_version(aligned) != 2:
        return compact_comparison(prediction, reference), None
    comparison = grouped_compact(alignment_pairs(aligned))
    groups = comparison.pop("groups")
    comparison["sequence_metrics"] = compact_comparison(*sequence)
    return comparison, groups


def scored_pairs(snapshot, alignment):
    """[(prediction, reference)] groups a grouped snapshot was scored from, else None. The groups
    are the lines of the confirmed correspondence; a whole-document snapshot carries the same two
    texts itself (rollback compatibility), which serve when the correspondence was not loaded."""
    if not grouped(snapshot):
        return None
    if alignment is None and {"prediction", "ground_truth_raw"} <= snapshot.keys():
        alignment = snapshot
    return alignment_pairs(alignment) if alignment is not None else None


def _mark(snapshot, aligned):
    if contract_version(aligned) == 2:
        snapshot.update(contract_version=2, contract_revision=SCORING_REVISION, scoring="correspondence_groups")
    return snapshot


def document_snapshot(comparison, *, aligned, field_ids, evaluated_at):
    """Whole-document snapshot to persist: metrics plus the facts needed to re-derive text.
    ``aligned`` is the confirmed alignment (or None). The contract markers are written
    only for v2, so a v1 snapshot is byte-for-byte what v1 always wrote."""
    snapshot = {**comparison, "alignment_applied": bool(aligned), "mode": "whole_document",
                "global_field_ids": field_ids, "evaluated_at": evaluated_at}
    if aligned:  # what fd5e43c stored for an aligned evaluation and reads back (rollback compatibility)
        snapshot.update(prediction=aligned["prediction"], ground_truth_raw=aligned["ground_truth_raw"],
                        line_confidences=aligned.get("line_confidences"))
    return _mark(snapshot, aligned)


def field_snapshot(comparison, *, aligned, field_id, evaluated_at, source_ground_truth=None):
    """Per-field snapshot to persist. ``alignment_applied`` is present only when true.
    ``source_ground_truth`` is the Field's own GT (the prediction row holds the aligned reference)."""
    snapshot = {**comparison, "mode": "per_field", "global_field_id": field_id, "evaluated_at": evaluated_at}
    if aligned:
        snapshot["alignment_applied"] = True
        # fd5e43c reads both keys of a per-field evaluation scored through a correspondence.
        snapshot.update(prediction=aligned["prediction"], source_ground_truth=source_ground_truth)
    return _mark(snapshot, aligned)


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
