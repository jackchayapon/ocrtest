"""Evaluation Contract v2, scoring revision 2: one score per confirmed correspondence group.

A v2 correspondence is a list of scoring units (``alignment_v2.evaluation_units``): a link
(detected boxes scored against consecutive GT lines), a GT line without a box (``missing``) or a
box without a GT line (``extra``). Revision 2 scores every unit on its own and adds the counts:

* character_edits = sum of the unit edit distances (code points of the v1-normalized text)
* gt_characters   = sum of the unit reference lengths. Every GT line is in exactly one unit, so
  this is the number of normalized GT characters; line breaks between units are not characters.
* CER = character_edits / gt_characters, WER = word_edits / gt_words. Unit rates are never averaged.
* empty reference (no GT characters at all): 0.0 without edits, otherwise 1.0, the same convention
  as every other aggregate in the application (``field_service.field_summary``).
* Exact Match = every unit is an exact match. A missing GT line with text, or an extra box with
  text, is therefore never an exact match.

A missing line contributes only deletions and an extra box only insertions, so the two can never
cancel each other, wherever they are in the document. The joined texts are kept for display only:
group ``i`` is line ``i`` of the prediction, and the events of every group are reported at their
offsets in those joined texts, so every reader of an (events, text) pair keeps working.

Scoring a pair is unchanged: normalization, CER/WER and the alignment are the v1 functions.
"""
from app.core.errors import AppError
from app.services.field_service import compact_comparison, comparison_view
from app.services.metrics_service import align_errors, character_text, tokenize_words

# v2 scoring revision. Absent on a stored v2 evaluation = revision 1 (one edit distance over the
# joined document text, written by candidates up to c86cb8e): superseded, never reinterpreted.
SCORING_REVISION = 2
SEPARATOR = "\n"  # between groups in the joined display texts; never counted as a character


def alignment_pairs(alignment):
    """[(prediction, reference)] of a confirmed v2 correspondence, in unit order.

    The correspondence stores one prediction line per unit and one reference line per unit that
    has GT. Units are in GT order (links and missing lines) followed by the extra boxes, and unit
    texts never contain a line break, so line ``i`` of both texts is unit ``i`` and the surplus
    prediction lines are the extra boxes.
    """
    predictions = (alignment.get("prediction") or "").split("\n")
    references = (alignment.get("ground_truth_raw") or "").split("\n")
    if len(references) > len(predictions):
        raise AppError("Confirm the full-image correspondence again before calculating", 409)
    return [(prediction, references[index] if index < len(references) else "")
            for index, prediction in enumerate(predictions)]


def grouped_compact(pairs):
    """Aggregate metrics of the groups plus the per-group metrics (``groups``)."""
    groups = [compact_comparison(prediction, reference) for prediction, reference in pairs]
    totals = {key: sum(group[key] for group in groups)
              for key in ("character_edits", "word_edits", "gt_characters", "gt_words")}
    return dict(
        cer=_rate(totals["character_edits"], totals["gt_characters"]),
        wer=_rate(totals["word_edits"], totals["gt_words"]),
        exact_match=all(group["exact_match"] for group in groups),
        **totals, groups=groups)


def _rate(edits, size):
    return edits / size if size else (1.0 if edits else 0.0)


def joined_texts(pairs):
    """(reference, prediction): the normalized group texts, one group per line."""
    return (SEPARATOR.join(character_text(reference) for _, reference in pairs),
            SEPARATOR.join(character_text(prediction) for prediction, _ in pairs))


def grouped_events(pairs, levels=("char", "word")):
    """Error events of every group. Character positions are offsets in ``joined_texts``; word
    positions count the tokens of the preceding groups."""
    events = []
    if "char" in levels:
        ref_offset = pred_offset = 0
        for prediction, reference in pairs:
            reference, prediction = character_text(reference), character_text(prediction)
            events += [dict(error_level="char", **event)
                       for event in align_errors(reference, prediction, ref_offset, pred_offset)]
            ref_offset += len(reference) + len(SEPARATOR)
            pred_offset += len(prediction) + len(SEPARATOR)
    if "word" in levels:
        ref_offset = pred_offset = 0
        for prediction, reference in pairs:
            reference, prediction = tokenize_words(reference), tokenize_words(prediction)
            events += [dict(error_level="word", **event)
                       for event in align_errors(reference, prediction, ref_offset, pred_offset)]
            ref_offset += len(reference)
            pred_offset += len(prediction)
    return events


def grouped_compare(pairs):
    """The detailed comparison of ``field_service.compare_field`` for a grouped evaluation."""
    reference, predicted = joined_texts(pairs)
    metrics = grouped_compact(pairs)
    metrics.pop("groups")
    return comparison_view(grouped_events(pairs), predicted, reference, metrics)
