"""Acceptance fixtures for full-image Evaluation Contract v2 (OCRLab_Evaluation_Contract_V2.md).

Separate from the frozen v1 fixtures (test_full_image_evaluation_contract.py), which must keep
passing unchanged. Synthetic references with known geometry and known edit counts; Ground Truth
never comes from a model. v2 changes correspondence (which boxes are compared with which GT lines)
and the reading order inside one GT line; the scoring functions are the v1 functions.

Negative controls: identical text in different positions, incorrect OCR text, swapped nearby
fields, misplaced boxes, missing and additional regions, confident but wrong text. In none of them
may the recognized text decide a correspondence.
"""
from types import SimpleNamespace as NS

import pytest

from app.core.errors import AppError
from app.schemas.spatial_comparison import SpatialComparison
from app.services import alignment_v2
from app.services.field_service import compact_comparison
from app.services.spatial_comparison import compare_spatial

TEXTS = ["บริษัท ซีดีจี จำกัด", "Total amount 1,250.00 THB", "วันที่ 7 ธันวาคม 2569", "Tax ID 0105537000001"]
BOXES = [[20, 20 + 50 * i, 420, 50 + 50 * i] for i in range(4)]
REFERENCES = [dict(id=f"gt-{i}", text=text, roi=dict(zip(("x1", "y1", "x2", "y2"), BOXES[i], strict=True)))
              for i, text in enumerate(TEXTS)]
DOCUMENT = "\n".join(TEXTS)


def det(text, bbox, confidence=None):
    box = dict(bbox=list(bbox), text=text)
    if confidence is not None:
        box["confidence"] = confidence
    return box


def compare(detections, references=REFERENCES, links=None, confirmed=True, final_text=None, extra=()):
    run = NS(id="00000000-0000-0000-0000-000000000002", status="success", archived=False,
             final_text="\n".join(d["text"] for d in detections) if final_text is None else final_text,
             fields=[NS(id="field", field_index=1, diagnostics={"boxes": detections})])
    case = NS(runs=[run], page_width=None, page_height=None, document=NS(width=500, height=500))
    data = SpatialComparison(run_id=run.id, confirmed_gt=confirmed, references=references, contract_version=2,
                             links=None if links is None else [dict(box_ids=b, reference_ids=r) for b, r in links],
                             extra_box_ids=list(extra))
    return compare_spatial(case, data)


def box_id(index):
    return f"field:{index}"


def edits(result):
    return [row["metrics"]["character_edits"] for row in result["rows"]]


# ---- identical behaviour where v1 was already right ----------------------------------------

def test_identical_layout_is_geometry_only_and_scores_zero():
    result = compare([det(t, b) for t, b in zip(TEXTS, BOXES, strict=True)])
    assert result["complete"] and not result["proposals"]
    assert result["basis_counts"] == {"geometry": 4}
    assert edits(result) == [0, 0, 0, 0]
    assert result["document_metrics"]["character_edits"] == 0


def test_reversed_detector_output_still_pairs_by_position():
    result = compare([det(t, b) for t, b in reversed(list(zip(TEXTS, BOXES, strict=True)))])
    assert [row["prediction"] for row in result["rows"]] == TEXTS
    assert result["document_metrics"]["character_edits"] == 0


def test_contract_v1_request_is_unchanged_by_v2_existing():
    """The default request is v1 and returns the v1 shape (no links, no contract_version)."""
    run = NS(id="00000000-0000-0000-0000-000000000003", status="success", archived=False, final_text=DOCUMENT,
             fields=[NS(id="f", field_index=1, diagnostics={"boxes": [det(t, b) for t, b in zip(TEXTS, BOXES, strict=True)]})])
    case = NS(runs=[run], page_width=None, page_height=None, document=NS(width=500, height=500))
    result = compare_spatial(case, SpatialComparison(run_id=run.id, confirmed_gt=True, references=REFERENCES))
    assert "contract_version" not in result and result["order_source"] == "stored_ocr_order"


# ---- C2-1 split reading order -------------------------------------------------------------

@pytest.mark.parametrize("right_first", [False, True])
def test_c2_1_split_line_is_read_left_to_right_whatever_the_stored_order(right_first):
    left, right = det("บริษัท ซีดีจี", [20, 20, 200, 50]), det("จำกัด", [210, 20, 420, 50])
    detections = ([right, left] if right_first else [left, right]) + [det(t, b) for t, b in zip(TEXTS[1:], BOXES[1:], strict=True)]
    result = compare(detections)
    assert result["rows"][0]["kind"] == "split" and result["rows"][0]["basis"] == "geometry"
    assert result["rows"][0]["prediction"] == "บริษัท ซีดีจี จำกัด"
    assert edits(result)[0] == 0  # correct recognition gets no error for being split


def test_c2_1_split_with_thai_combining_marks_keeps_each_fragment_intact():
    left, right = det("วันที่ 7", [20, 120, 150, 150]), det("ธันวาคม 2569", [160, 120, 420, 150])
    detections = [det(TEXTS[0], BOXES[0]), det(TEXTS[1], BOXES[1]), right, left, det(TEXTS[3], BOXES[3])]
    result = compare(detections)
    assert result["rows"][2]["prediction"] == "วันที่ 7 ธันวาคม 2569" and edits(result)[2] == 0


def test_c2_1_does_not_sort_the_document_globally_two_columns():
    references = [dict(id="L1", text="left one", roi=dict(x1=0, y1=0, x2=200, y2=30)),
                  dict(id="L2", text="left two", roi=dict(x1=0, y1=40, x2=200, y2=70)),
                  dict(id="R1", text="right one", roi=dict(x1=260, y1=0, x2=480, y2=30))]
    detections = [det("right one", [260, 0, 480, 30]), det("left two", [0, 40, 200, 70]), det("left one", [0, 0, 200, 30])]
    result = compare(detections, references)
    assert [row["prediction"] for row in result["rows"]] == ["left one", "left two", "right one"]
    assert result["document_metrics"]["character_edits"] == 0


# ---- C2-2 merge ----------------------------------------------------------------------------

def merged(text=None):
    return det(text or f"{TEXTS[0]} {TEXTS[1]}", [20, 20, 420, 100])


# A sent link list is the complete decision: the confirmed merge plus the geometry links of the
# other two boxes (what the UI sends after "accept proposal").
MERGE_LINKS = [([box_id(0)], ["gt-0", "gt-1"]), ([box_id(1)], ["gt-2"]), ([box_id(2)], ["gt-3"])]


def test_c2_2_merged_box_is_proposed_never_applied_without_confirmation():
    result = compare([merged()] + [det(t, b) for t, b in zip(TEXTS[2:], BOXES[2:], strict=True)])
    assert not result["complete"] and result["document_metrics"] is None
    [proposal] = result["proposals"]
    assert (proposal["reason"], proposal["kind"], proposal["reference_ids"]) == ("merge", "merge", ["gt-0", "gt-1"])


def test_c2_2_confirmed_merge_of_correct_text_has_zero_errors_at_every_level():
    result = compare([merged()] + [det(t, b) for t, b in zip(TEXTS[2:], BOXES[2:], strict=True)],
                     links=MERGE_LINKS)
    assert result["complete"] and result["basis_counts"]["proposal_geometry"] == 1
    assert [row["kind"] for row in result["rows"]] == ["merge", "one_to_one", "one_to_one"]
    assert edits(result) == [0, 0, 0]
    assert result["document_metrics"]["character_edits"] == 0
    # The merged text is compared once: it is not copied into a second GT row.
    assert sum(row["prediction"].count("Total amount") for row in result["rows"]) == 1


def test_c2_2_merge_with_one_substitution_counts_exactly_one_edit():
    wrong = f"{TEXTS[0]} {TEXTS[1].replace('1,250', '1,251')}"
    result = compare([det(wrong, [20, 20, 420, 100])] + [det(t, b) for t, b in zip(TEXTS[2:], BOXES[2:], strict=True)],
                     links=MERGE_LINKS)
    assert edits(result) == [1, 0, 0] and result["document_metrics"]["character_edits"] == 1


def test_c2_2_missing_and_extra_text_stay_penalised_in_a_merge():
    short = det(TEXTS[0], [20, 20, 420, 100])  # covers two GT lines but reads only the first
    result = compare([short] + [det(t, b) for t, b in zip(TEXTS[2:], BOXES[2:], strict=True)],
                     links=MERGE_LINKS)
    assert edits(result)[0] == len(" " + TEXTS[1])
    extra = det(f"{TEXTS[0]} {TEXTS[1]} XYZ", [20, 20, 420, 100])
    result = compare([extra] + [det(t, b) for t, b in zip(TEXTS[2:], BOXES[2:], strict=True)],
                     links=MERGE_LINKS)
    assert edits(result)[0] == 4


def test_c2_2_rejects_a_merge_of_non_adjacent_lines():
    with pytest.raises(AppError, match="consecutive"):
        compare([merged()] + [det(t, b) for t, b in zip(TEXTS[2:], BOXES[2:], strict=True)],
                links=[([box_id(0)], ["gt-0", "gt-2"])])


def test_c2_2_rejects_double_counting_a_box_or_a_line():
    detections = [det(t, b) for t, b in zip(TEXTS, BOXES, strict=True)]
    with pytest.raises(AppError, match="only one link"):
        compare(detections, links=[([box_id(0)], ["gt-0"]), ([box_id(0)], ["gt-1"])])
    with pytest.raises(AppError, match="only one link"):
        compare(detections, links=[([box_id(0)], ["gt-0"]), ([box_id(1)], ["gt-0"])])


def test_c2_2_document_and_group_levels_are_consistent():
    """The document score is the sum over the groups (scoring revision 2). Hand count: the merged
    group is lines 1 and 2 joined by one space, 19 + 1 + 25 = 45 characters; then 21 and 20. One
    substituted digit in line 3: 1 / 86. Line breaks between groups are not characters."""
    wrong = det(TEXTS[2].replace("7", "8"), BOXES[2])
    result = compare([merged(), wrong, det(TEXTS[3], BOXES[3])], links=MERGE_LINKS)
    assert edits(result) == [0, 1, 0]
    assert [row["metrics"]["gt_characters"] for row in result["rows"]] == [45, 21, 20]
    score = result["document_metrics"]
    assert (score["character_edits"], score["gt_characters"], score["exact_match"]) == (1, 86, False)
    assert score["cer"] == pytest.approx(1 / 86)
    # The text-sequence comparison is reported beside it, under its own name.
    assert result["sequence_metrics"] == compact_comparison("\n".join(d["text"] for d in [merged(), wrong, det(TEXTS[3], BOXES[3])]), DOCUMENT)


# ---- C2-3 ambiguous overlap ----------------------------------------------------------------

def test_c2_3_wide_box_overlapping_neighbours_is_proposed_by_geometry_and_labelled():
    wide = det(TEXTS[1], [20, 64, 420, 136])  # 36 px taller: covers gt-1 and about half of gt-2
    detections = [det(TEXTS[0], BOXES[0]), wide, det(TEXTS[2], BOXES[2]), det(TEXTS[3], BOXES[3])]
    result = compare(detections)
    [proposal] = result["proposals"]
    assert proposal["reference_ids"] == ["gt-1"] and proposal["reason"] in {"overlap", "merge"}
    assert result["document_metrics"] is None  # a proposal is not a correspondence


def test_c2_3_text_never_breaks_a_geometric_tie():
    """Two references with identical overlap and centre distance: whatever the text says, the
    pairing is left to a person (negative control: text that matches one side exactly)."""
    refs = [dict(id="a", text="AAAA", roi=dict(x1=0, y1=0, x2=100, y2=40)),
            dict(id="b", text="BBBB", roi=dict(x1=0, y1=40, x2=100, y2=80))]
    result = compare([det("AAAA", [0, 20, 100, 60])], refs)
    assert result["unresolved"] == [box_id(0)] and not result["proposals"]


# ---- C2-4 displaced regions ----------------------------------------------------------------

def test_c2_4_displaced_box_gets_a_geometric_proposal_with_text_shown_only_as_evidence():
    moved = det(TEXTS[2], [20, 138, 420, 168])  # 18 px low: overlaps gt-2 less than half
    detections = [det(TEXTS[0], BOXES[0]), det(TEXTS[1], BOXES[1]), moved, det(TEXTS[3], BOXES[3])]
    result = compare(detections)
    [proposal] = result["proposals"]
    assert proposal["reason"] == "displaced" and proposal["reference_ids"] == ["gt-2"]
    assert proposal["evidence"]["text_similarity"] == 1.0
    # Unconfirmed: nothing is scored. Confirmed: one geometry-proposed link.
    assert result["document_metrics"] is None
    confirmed = compare(detections, links=[([box_id(i)], [f"gt-{i}"]) for i in range(4)])
    assert confirmed["basis_counts"] == {"geometry": 3, "proposal_geometry": 1}


@pytest.mark.parametrize("text", ["ข้อความผิดทั้งหมด", TEXTS[1]])
def test_c2_4_wrong_or_misleading_text_does_not_change_the_proposal(text):
    """Negative controls: confident but wrong text, and text identical to ANOTHER line."""
    moved = det(text, [20, 138, 420, 168], confidence=0.99)
    detections = [det(TEXTS[0], BOXES[0]), det(TEXTS[1], BOXES[1]), moved, det(TEXTS[3], BOXES[3])]
    [proposal] = compare(detections)["proposals"]
    assert proposal["reference_ids"] == ["gt-2"]


def test_c2_4_far_away_box_is_extra_not_forced_onto_a_line():
    far = det("stamp", [430, 400, 490, 420])
    result = compare([det(t, b) for t, b in zip(TEXTS, BOXES, strict=True)] + [far])
    assert result["proposals"] == [] and result["extra"] == 1
    # Five inserted characters, nothing else: the extra box is its own group (no separator edit).
    score = result["document_metrics"]
    assert result["rows"][-1]["kind"] == "extra" and (score["character_edits"], score["gt_characters"]) == (5, 85)
    assert score["exact_match"] is False


def test_swapped_nearby_fields_keep_their_geometric_owner():
    detections = [det(TEXTS[0], BOXES[0]), det(TEXTS[2], BOXES[1]), det(TEXTS[1], BOXES[2]), det(TEXTS[3], BOXES[3])]
    result = compare(detections)
    # The detector read line 2's position as line 3's text: that is a recognition error, not a re-pairing.
    assert [row["reference_ids"] for row in result["rows"]] == [["gt-0"], ["gt-1"], ["gt-2"], ["gt-3"]]
    assert edits(result)[1] > 0 and edits(result)[2] > 0


def test_missing_region_is_a_full_deletion():
    result = compare([det(t, b) for i, (t, b) in enumerate(zip(TEXTS, BOXES, strict=True)) if i != 2])
    assert result["rows"][2]["kind"] == "missing" and edits(result)[2] == len(TEXTS[2])


# ---- C2-5 text-only ------------------------------------------------------------------------

def test_c2_5_without_geometry_lines_are_proposed_in_order_and_need_confirmation():
    refs = [dict(r, roi=None) for r in REFERENCES]
    result = compare([det(t, b) for t, b in zip(TEXTS, BOXES, strict=True)], refs)
    assert not result["geometry_available"] and not result["complete"]
    assert [p["basis"] for p in result["proposals"]] == ["proposal_order"] * 4
    assert [p["reference_ids"] for p in result["proposals"]] == [["gt-0"], ["gt-1"], ["gt-2"], ["gt-3"]]


def test_c2_5_missing_line_in_the_middle_is_not_hidden_by_text_matching():
    """Order-based, text-blind: with one OCR line missing, later lines are proposed by position and
    a person must fix them. A text matcher would silently skip the gap and hide the deletion."""
    refs = [dict(r, roi=None) for r in REFERENCES]
    ocr = [TEXTS[0], TEXTS[1], TEXTS[3]]
    result = compare([dict(text=t, bbox=None) for t in ocr], refs, final_text="\n".join(ocr))
    assert [p["reference_ids"] for p in result["proposals"]] == [["gt-0"], ["gt-1"], ["gt-2"]]
    fixed = compare([dict(text=t, bbox=None) for t in ocr], refs, final_text="\n".join(ocr),
                    links=[(["line:0"], ["gt-0"]), (["line:1"], ["gt-1"]), (["line:2"], ["gt-3"])])
    assert fixed["complete"] and [row["kind"] for row in fixed["rows"]] == ["one_to_one", "one_to_one", "missing", "one_to_one"]
    assert edits(fixed)[2] == len(TEXTS[2])


def test_repeated_text_is_never_assigned_by_text():
    refs = [dict(id="a", text="12", roi=dict(x1=0, y1=0, x2=100, y2=30)),
            dict(id="b", text="12", roi=dict(x1=0, y1=100, x2=100, y2=130))]
    result = compare([det("12", [0, 100, 100, 130]), det("12", [0, 0, 100, 30])], refs)
    assert [row["box_ids"] for row in result["rows"]] == [["field:1"], ["field:0"]]


def test_basis_is_decided_by_the_server_not_the_client():
    detections = [det(t, b) for t, b in zip(TEXTS, BOXES, strict=True)]
    # Pairing line 0's box with gt-1 is not geometry and not a proposal: it is recorded as manual.
    result = compare(detections, links=[([box_id(0)], ["gt-1"]), ([box_id(1)], ["gt-0"]),
                                        ([box_id(2)], ["gt-2"]), ([box_id(3)], ["gt-3"])])
    assert result["basis_counts"] == {"manual": 2, "geometry": 2}


def test_v2_unit_helper_rejects_unknown_ids():
    with pytest.raises(AppError, match="Unknown"):
        alignment_v2.validate_links([dict(box_ids=["nope"], reference_ids=["gt-0"], basis="manual")],
                                    REFERENCES, [dict(id="x", bbox=[0, 0, 1, 1], text="", order=1)])


# ---- rejecting a proposal ------------------------------------------------------------------

def test_rejected_proposal_is_declared_extra_and_scored_as_insertion_plus_deletion():
    """A person may reject a geometric proposal. The box then counts as extra and its GT line as
    missing; nothing is hidden and the decision is returned for review."""
    moved = det(TEXTS[2], [20, 138, 420, 168])
    detections = [det(TEXTS[0], BOXES[0]), det(TEXTS[1], BOXES[1]), moved, det(TEXTS[3], BOXES[3])]
    links = [([box_id(i)], [f"gt-{i}"]) for i in (0, 1, 3)]
    pending = compare(detections, links=links)
    assert pending["pending"] and not pending["complete"]
    result = compare(detections, links=links, extra=[box_id(2)])
    assert result["complete"] and result["declared_extra"] == [box_id(2)]
    assert result["missing"] == 1 and result["extra"] == 1
    assert result["document_metrics"]["character_edits"] > 0


def test_declared_extra_box_cannot_also_be_linked_or_unknown():
    detections = [det(t, b) for t, b in zip(TEXTS, BOXES, strict=True)]
    with pytest.raises(AppError):
        compare(detections, links=[([box_id(0)], ["gt-0"])], extra=[box_id(0)])
    with pytest.raises(AppError):
        compare(detections, extra=["field:99"])


def test_declared_extra_is_rejected_in_a_v1_request():
    with pytest.raises(ValueError):
        SpatialComparison(run_id="00000000-0000-0000-0000-000000000002", references=REFERENCES,
                          extra_box_ids=["field:0"])


def test_an_empty_link_list_is_a_decision_not_a_request_for_geometry():
    """Every box declared extra: nothing is linked, every GT line is missing."""
    detections = [det(t, b) for t, b in zip(TEXTS, BOXES, strict=True)]
    result = compare(detections, links=[], extra=[box_id(i) for i in range(4)])
    assert result["links"] == [] and result["missing"] == 4 and result["extra"] == 4 and result["complete"]


# ---- cohorts: v1 and v2 results are never averaged together --------------------------------

def _scored_run(contract):
    from datetime import datetime, timezone
    evaluation = {"evaluated_at": datetime(2026, 12, 7, tzinfo=timezone.utc).isoformat()}
    if contract in (2, "superseded"):
        evaluation["contract_version"] = 2
    if contract == 2:
        evaluation["contract_revision"] = 2
    return NS(id=f"run-{contract}", status="success", document_evaluation=evaluation, fields=[],
              metric_records=[NS(text_kind="final", cer=0.1, created_at=None)], created_at=None)


@pytest.mark.parametrize("cohort", [1, 2])
def test_analytics_cohort_excludes_the_other_contract(cohort):
    from app.services.matrix_service import MatrixService
    case = NS(id="case", workflow="global", evaluation_mode="whole_document", global_fields=[],
              document_gt_confirmed_at="2026-12-07", ground_truth_raw="x")
    excluded = set()
    v1, v2 = _scored_run(1), _scored_run(2)
    assert (MatrixService.evaluation(case, v1, cohort, excluded) is None) == (cohort == 2)
    assert (MatrixService.evaluation(case, v2, cohort, excluded) is None) == (cohort == 1)
    assert len(excluded) == 1
    # A v2 score of the superseded scoring revision 1 (no contract_revision) is in neither cohort.
    old, superseded = _scored_run("superseded"), set()
    assert MatrixService.evaluation(case, old, cohort, excluded, superseded) is None
    assert len(excluded) == 2 and superseded == {("case", "run-superseded")}
    # Without a cohort rule (legacy static callers) both are eligible, as before v2 existed.
    assert MatrixService.evaluation(case, v1) and MatrixService.evaluation(case, v2)


def test_snapshot_without_marker_is_v1_and_v2_marker_is_only_written_for_v2():
    from app.services.evaluation_snapshot import (
        document_snapshot,
        field_snapshot,
        snapshot_contract_version,
    )
    texts = {"prediction": "a", "ground_truth_raw": "a"}
    v1 = document_snapshot({"cer": 0}, aligned={"fixed_gt": True, **texts}, field_ids=[], evaluated_at="t")
    v2 = document_snapshot({"cer": 0}, aligned={"contract_version": 2, **texts}, field_ids=[], evaluated_at="t")
    none = field_snapshot({"cer": 0}, aligned=None, field_id="f", evaluated_at="t")
    assert "contract_version" not in v1 and "contract_version" not in none
    assert snapshot_contract_version(v1) == 1 and snapshot_contract_version(v2) == 2
    assert (v2["contract_revision"], v2["scoring"]) == (2, "correspondence_groups")
    # Stored by c86cb8e: v2 marker without a revision = scoring revision 1 = superseded (0).
    assert snapshot_contract_version({"cer": 0, "contract_version": 2}) == 0
    assert snapshot_contract_version(None) == 1
