from itertools import chain

from app.core.errors import AppError
from app.db.models import OCRField, now
from app.repositories.field_repository import FieldRepository
from app.services.metrics_service import (
    calculate_metrics,
    character_text,
    error_events,
    levenshtein,
    normalize_text,
    tokenize_words,
)


def compact_comparison(prediction, ground_truth):
    predicted, reference = character_text(prediction), character_text(ground_truth)
    return dict(**calculate_metrics(prediction, ground_truth),
                character_edits=levenshtein(reference, predicted),
                word_edits=levenshtein(tokenize_words(ground_truth), tokenize_words(prediction)),
                gt_characters=len(reference), gt_words=len(tokenize_words(ground_truth)))


class ComparisonSpans:
    """Matches and errors of ``predicted`` in reading order, from ordered character events."""
    __slots__ = ("events", "predicted")

    def __init__(self, events, predicted):
        self.events, self.predicted = events, predicted

    def __iter__(self):
        # Reconstruct matches/gaps from the existing ordered alignment, not another diff algorithm.
        predicted, ref_cursor, pred_cursor = self.predicted, 0, 0
        for event in self.events:
            if event["error_level"] != "char":
                continue
            kind = event["error_type"]
            position = event["ocr_position"]
            if position is None:
                position = pred_cursor + event["ground_truth_position"] - ref_cursor
            gap = position - pred_cursor
            if gap:
                yield dict(kind="equal", text=predicted[pred_cursor:position])
            pred_cursor, ref_cursor = position, ref_cursor + gap
            yield dict(kind=kind, text=event["ocr_unit"] or "", missing=event["ground_truth_unit"])
            if kind != "deletion":
                pred_cursor += 1
            if kind != "insertion":
                ref_cursor += 1
        if pred_cursor < len(predicted):
            yield dict(kind="equal", text=predicted[pred_cursor:])


class Chained:
    """The items of several iterables in order, as often as it is iterated."""
    __slots__ = ("parts",)

    def __init__(self, parts):
        self.parts = parts

    def __iter__(self):
        return chain.from_iterable(self.parts)


def comparison_view(events, predicted, reference, metrics, rows=list):
    """Detailed comparison from an ordered edit script between ``reference`` and ``predicted``.

    ``rows`` makes the two long lists: ``list`` holds them, ``json_response.Rows`` leaves them to
    be written item by item while the response is encoded."""
    return dict(
        **metrics,
        normalized_ocr=predicted,
        normalized_ground_truth=reference,
        events=rows(events),
        spans=rows(ComparisonSpans(events, predicted)),
    )


def compare_field(prediction, ground_truth, rows=list):
    predicted, reference = character_text(prediction), character_text(ground_truth)
    characters, words = error_events(prediction, ground_truth)
    return comparison_view(Chained([characters, words]), predicted, reference, dict(
        **calculate_metrics(prediction, ground_truth),
        character_edits=len(characters),
        word_edits=len(words),
        gt_characters=len(reference),
        gt_words=len(tokenize_words(ground_truth)),
    ), rows)


def field_summary(fields):
    confirmed = [f.evaluation for f in fields if f.confirmed_at and f.evaluation]
    if not confirmed:
        return dict(
            confirmed_fields=0, total_fields=len(fields), cer=None, wer=None, exact_match=None
        )
    chars = sum(f["gt_characters"] for f in confirmed)
    words = sum(f["gt_words"] for f in confirmed)
    char_edits = sum(f["character_edits"] for f in confirmed)
    word_edits = sum(f["word_edits"] for f in confirmed)
    return dict(
        confirmed_fields=len(confirmed),
        total_fields=len(fields),
        character_edits=char_edits,
        word_edits=word_edits,
        gt_characters=chars,
        gt_words=words,
        cer=char_edits / chars if chars else (1.0 if char_edits else 0.0),
        wer=word_edits / words if words else (1.0 if word_edits else 0.0),
        exact_match=all(f["exact_match"] for f in confirmed),
    )


class FieldService:
    def __init__(self, session):
        self.repository = FieldRepository(session)

    @staticmethod
    def generate(run):
        if run.status != "success" or run.fields:
            return
        # No text splitting or cross-pipeline matching. Null geometry remains null.
        for index, box in enumerate(run.boxes or []):
            if not isinstance(box.get("text"), str):
                continue
            run.fields.append(
                OCRField(
                    field_index=index,
                    ocr_text=box["text"],
                    confidence=box.get("rec_confidence"),
                    geometry={
                        key: box.get(key)
                        for key in ("polygon", "bbox", "crop_polygon", "crop_bbox")
                    },
                )
            )

    def list_fields(self, case_id, run_id):
        run = self.repository.run(case_id, run_id)
        return run.fields

    def check(self, case_id, run_id, field_id, text):
        field = self.repository.field(case_id, run_id, field_id)
        if field.global_field_id:
            raise AppError("Use the canonical Global Field evaluation endpoint", 409)
        return compare_field(field.ocr_text, text)

    def update(self, case_id, run_id, field_id, data):
        field = self.repository.field(case_id, run_id, field_id, lock=True)
        if field.global_field_id:
            raise AppError("Ground Truth is shared through the Global Field", 409)
        field.ground_truth_raw = data.ground_truth_raw
        field.ground_truth_normalized = normalize_text(data.ground_truth_raw)
        field.confirmed_at = now() if data.confirmed else None
        # Replacement JSON snapshot: repeated checks/confirmations cannot append duplicate events.
        field.evaluation = (
            compact_comparison(field.ocr_text, data.ground_truth_raw) if data.confirmed else None
        )
        field.updated_at = now()
        self.repository.save()
        return field
