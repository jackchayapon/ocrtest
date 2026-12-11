"""V3.1 regression: Evaluation Contract v2 scores the confirmed correspondence (MET-2) and the
complete OCR output (MET-1); an empty link list is not a decision (MET-7).

Every expected number comes from ``fixtures/v31_correspondence_cases.json``: hand-counted edits
and GT characters per correspondence unit, twelve of the cases written by the independent reviewer.
The expectations are literals; nothing here is computed with the metric code under test.

At the reviewed candidate c86cb8e these tests fail: A04-A07, A09, A11, B01, B02 and B05 score one
edit distance over the joined text, A12 scores two of three OCR lines, A14 is saved.
"""
import json
from pathlib import Path
from types import SimpleNamespace as NS

import pytest

from app.core.errors import AppError
from app.schemas.spatial_comparison import SpatialComparison
from app.services.full_image_alignment import save_alignment
from app.services.spatial_comparison import compare_spatial

FIXTURES = json.loads((Path(__file__).parent / "fixtures" / "v31_correspondence_cases.json").read_text(encoding="utf-8"))
RUN_ID = "00000000-0000-0000-0000-0000000000aa"


def build(case):
    gt_lines = [text for text, _ in case["gt"]]
    references = [dict(id=f"gt-{i}", text=text, roi=dict(zip(("x1", "y1", "x2", "y2"), roi, strict=True)) if roi else None)
                  for i, (text, roi) in enumerate(case["gt"])]
    boxes = [dict(text=text, bbox=bbox) for text, bbox in case["det"]]
    final_text = "\n".join(text for text, _ in case["det"])
    field = NS(id="F", field_index=1, diagnostics={"boxes": boxes}, ocr_text=final_text, evaluation=None, confirmed_at=None)
    run = NS(id=RUN_ID, status="success", archived=False, final_text=final_text, fields=[field],
             document_evaluation=None, metric_records=[])
    record = NS(workflow="global", runs=[run], page_width=1000, page_height=1000, document=NS(width=1000, height=1000),
                global_fields=[NS(id="G", roi=dict(x1=0, y1=0, x2=1000, y2=1000))],
                ground_truth_raw="\n".join(gt_lines), full_image_alignment=None)
    return record, run, references, final_text


def request(references, decision, confirmed=True):
    links = decision.get("links")
    return SpatialComparison(run_id=RUN_ID, references=references, confirmed_gt=confirmed, contract_version=2,
                             links=None if links is None else [dict(box_ids=b, reference_ids=r) for b, r in links],
                             extra_box_ids=list(decision.get("extra", ())))


def rate(edits, size):
    return edits / size


@pytest.mark.parametrize("case", FIXTURES["cases"], ids=[c["name"][:3] for c in FIXTURES["cases"]])
def test_document_score_is_the_sum_over_the_confirmed_correspondence_units(case):
    record, run, references, final_text = build(case)
    undecided = dict(links=None)

    preview = compare_spatial(record, request(references, undecided))
    assert preview["complete"] is case["preview_complete"]
    if not preview["complete"]:
        # Nothing is scored and nothing can be saved before a person has decided.
        assert preview["document_metrics"] is None and all(row["metrics"] is None for row in preview["rows"])
        with pytest.raises(AppError) as refused:
            save_alignment(record, request(references, undecided))
        assert refused.value.status_code == 422
    if "refused_decision" in case:  # a decision that covers only part of the OCR output
        with pytest.raises(AppError) as refused:
            save_alignment(record, request(references, case["refused_decision"]))
        assert refused.value.status_code == 422

    decided = compare_spatial(record, request(references, case["decision"]))
    assert decided["complete"]
    assert [[row["ground_truth"], row["prediction"]] for row in decided["rows"]] == case["units"]
    assert [row["metrics"]["character_edits"] for row in decided["rows"]] == case["edits"]
    assert [row["metrics"]["gt_characters"] for row in decided["rows"]] == case["chars"]

    edits, chars = sum(case["edits"]), sum(case["chars"])
    score = decided["document_metrics"]
    assert (score["character_edits"], score["gt_characters"]) == (edits, chars)
    assert score["cer"] == pytest.approx(rate(edits, chars))
    assert score["exact_match"] is case["exact_match"]
    if "word_edits" in case:
        assert (score["word_edits"], score["gt_words"]) == (sum(case["word_edits"]), sum(case["words"]))
        assert score["wer"] == pytest.approx(rate(sum(case["word_edits"]), sum(case["words"])))
    if "sequence" in case:  # the text-sequence comparison stays available under its own name
        sequence = decided["sequence_metrics"]
        assert [sequence["character_edits"], sequence["gt_characters"]] == case["sequence"]

    stored = save_alignment(record, request(references, case["decision"]))
    predictions, truths = stored["prediction"].split("\n"), stored["ground_truth_raw"].split("\n")
    assert [[truths[i] if i < len(truths) else "", predictions[i]] for i in range(len(predictions))] == case["units"]
    assert len(truths) <= len(predictions)
    # Immutable inputs: the stored OCR output and the Ground Truth are not rewritten.
    assert run.final_text == final_text and run.fields[0].ocr_text == final_text
    assert record.ground_truth_raw == "\n".join(text for text, _ in case["gt"])
    assert [box["text"] for box in run.fields[0].diagnostics["boxes"]] == [text for text, _ in case["det"]]
    if "prediction_units" in case:  # where the units came from is reported, never guessed by the client
        assert preview["prediction_units"] == stored["prediction_units"] == case["prediction_units"]
        assert preview["detector_boxes_incomplete"] is case.get("detector_boxes_incomplete", False)


@pytest.mark.parametrize("case", FIXTURES["refused"], ids=[c["name"][:3] for c in FIXTURES["refused"]])
def test_units_without_a_decision_are_reported_and_never_scored(case):
    record, _, references, _ = build(case)
    result = compare_spatial(record, request(references, case["decision"]))
    assert not result["complete"] and result["unassigned"] == case["unassigned"]
    assert result["document_metrics"] is None and all(row["metrics"] is None for row in result["rows"])
    with pytest.raises(AppError) as refused:
        save_alignment(record, request(references, case["decision"]))
    assert refused.value.status_code == 422 and record.full_image_alignment is None


def test_position_of_a_missing_line_does_not_change_the_score():
    """A06 and A07 are one error (a GT line without a region, its text in a far region)."""
    by_name = {case["name"][:3]: case for case in FIXTURES["cases"]}
    scores = []
    for name in ("A06", "A07"):
        record, _, references, _ = build(by_name[name])
        scores.append(compare_spatial(record, request(references, by_name[name]["decision"]))["document_metrics"])
    assert [(s["character_edits"], s["gt_characters"], s["exact_match"]) for s in scores] == [(6, 11, False)] * 2


def test_unit_rates_are_not_averaged():
    """B06: units 0/14 and 1/12. The document CER is 1/26, not the mean of 0 and 1/12."""
    case = next(c for c in FIXTURES["cases"] if c["name"].startswith("B06"))
    record, _, references, _ = build(case)
    score = compare_spatial(record, request(references, case["decision"]))["document_metrics"]
    assert score["cer"] == pytest.approx(1 / 26) and score["cer"] != pytest.approx((0 + 1 / 12) / 2)


def test_empty_reference_convention():
    from app.services.correspondence_scoring import grouped_compact
    nothing = grouped_compact([("", "")])
    assert (nothing["cer"], nothing["wer"], nothing["exact_match"], nothing["gt_characters"]) == (0.0, 0.0, True, 0)
    only_extra = grouped_compact([("ab", "")])
    assert (only_extra["cer"], only_extra["character_edits"], only_extra["gt_characters"], only_extra["exact_match"]) == (
        1.0, 2, 0, False)
