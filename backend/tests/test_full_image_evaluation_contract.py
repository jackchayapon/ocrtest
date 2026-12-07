"""Acceptance fixtures for full-image evaluation as it is defined today (contract v1).

Synthetic references with known geometry and known edit counts. The detector side differs the
way real pipelines differ: order, number of regions, split and merged regions, failed
recognition. Ground Truth never comes from a model and nothing is paired by array index.

These tests pin the stored meaning of the metrics. A deliberate change of any expectation in
this file is a change of the evaluation contract: it needs a new contract version and a
compatibility plan for results that were stored under this one.
"""

from itertools import permutations
from types import SimpleNamespace as NS

import pytest

from app.schemas.spatial_comparison import SpatialComparison
from app.services.field_service import compact_comparison
from app.services.spatial_comparison import compare_spatial

# Four reference lines, Thai and English mixed, stacked top to bottom on a 500 x 500 page.
TEXTS = ["บริษัท ซีดีจี จำกัด", "Total amount 1,250.00 THB", "วันที่ 7 ธันวาคม 2569", "Tax ID 0105537000001"]
BOXES = [[20, 20 + 50 * i, 420, 50 + 50 * i] for i in range(4)]
REFERENCES = [
    dict(id=f"gt-{i}", text=text, roi=dict(zip(("x1", "y1", "x2", "y2"), BOXES[i], strict=True)))
    for i, text in enumerate(TEXTS)
]
GROUND_TRUTH = "\n".join(TEXTS)


def compare_with_overrides(detections, overrides):
    return compare(detections, overrides=overrides)


def compare(detections, references=REFERENCES, overrides=()):
    run = NS(
        id="00000000-0000-0000-0000-000000000001",
        status="success",
        archived=False,
        final_text="\n".join(d["text"] for d in detections),
        fields=[NS(id="field", field_index=1, diagnostics={"boxes": detections})],
    )
    case = NS(runs=[run], page_width=None, page_height=None, document=NS(width=500, height=500))
    data = SpatialComparison(
        run_id=run.id, confirmed_gt=True, references=references, overrides=list(overrides)
    )
    return compare_spatial(case, data)


def detection(index, text=None, bbox=None):
    return dict(bbox=list(bbox or BOXES[index]), text=TEXTS[index] if text is None else text)


@pytest.mark.parametrize("order", list(permutations(range(4))))
def test_pairing_follows_position_for_every_detection_order(order):
    result = compare([detection(i) for i in order])
    assert [row["status"] for row in result["rows"]] == ["matched"] * 4
    assert [row["prediction"] for row in result["rows"]] == TEXTS
    # Each reference names the region that covers it, wherever the detector listed it.
    assert [row["model_orders"] for row in result["rows"]] == [[order.index(i) + 1] for i in range(4)]
    assert result["spatial_metrics"]["character_edits"] == 0
    assert result["spatial_metrics"]["exact_match"] is True
    # The text in detector order is a different measurement and is reported as such.
    stored = result["stored_order_metrics"]
    assert (stored["character_edits"] == 0) is (order == (0, 1, 2, 3))
    assert result["order_source"] == "stored_ocr_order"


def test_equal_texts_are_paired_by_position_not_by_text():
    references = [dict(r, text="12") if i in (1, 2) else r for i, r in enumerate(REFERENCES)]
    result = compare([detection(0), detection(2, "12"), detection(1, "12"), detection(3)], references)
    assert [row["model_orders"] for row in result["rows"]] == [[1], [3], [2], [4]]
    assert result["spatial_metrics"]["character_edits"] == 0


def test_missing_region_counts_every_reference_character_as_a_deletion():
    result = compare([detection(i) for i in (0, 1, 3)])
    row = result["rows"][2]
    assert (row["status"], row["prediction"], row["model_orders"]) == ("missing", "", [])
    assert row["metrics"]["character_edits"] == len(TEXTS[2]) == 21
    assert row["metrics"]["cer"] == 1.0
    assert (result["missing"], result["extra"], result["ambiguous"]) == (1, 0, 0)
    # Document level: the line and the separator that joined it to the next one.
    assert result["spatial_metrics"]["character_edits"] == 21 + 1
    assert result["spatial_metrics"]["gt_characters"] == len(GROUND_TRUTH)
    assert not result["order_complete"]


def test_extra_region_is_kept_and_counted_as_insertions():
    extra = dict(bbox=[20, 400, 200, 430], text="###")
    result = compare([detection(0), detection(1), extra, detection(2), detection(3)])
    assert [row["prediction"] for row in result["rows"]] == TEXTS
    assert (result["missing"], result["extra"]) == (0, 1)
    assert result["matches"][2]["status"] == "extra" and result["matches"][2]["reference_id"] is None
    # Three characters and the separator in front of them; nothing is dropped to look better.
    assert result["spatial_metrics"]["character_edits"] == 3 + 1


def test_failed_recognition_stays_in_the_score():
    result = compare([detection(0), detection(1, ""), detection(2), detection(3)])
    row = result["rows"][1]
    assert (row["status"], row["prediction"]) == ("matched", "")
    assert row["metrics"]["character_edits"] == len(TEXTS[1]) == 25
    assert row["metrics"]["cer"] == 1.0 and row["metrics"]["exact_match"] is False
    assert result["spatial_metrics"]["character_edits"] == 25 + 1
    assert result["missing"] == 0  # the region exists; only its text is empty


def test_one_reference_split_into_two_regions_is_joined_in_detector_order():
    left = detection(1, "Total amount", [20, 70, 200, 100])
    right = detection(1, "1,250.00 THB", [220, 70, 420, 100])
    result = compare([detection(0), left, right, detection(2), detection(3)])
    row = result["rows"][1]
    assert (row["status"], row["prediction"], row["model_orders"]) == ("split", TEXTS[1], [2, 3])
    assert row["metrics"]["character_edits"] == 0
    assert result["spatial_metrics"]["character_edits"] == 0

    # v1: the parts are joined in the order the detector listed them, not left to right. A
    # detector that lists the right part first is charged for it even though every character
    # was read correctly. Changing this is a contract change (see the Stage 5 proposal).
    result = compare([detection(0), right, left, detection(2), detection(3)])
    row = result["rows"][1]
    assert (row["status"], row["prediction"]) == ("split", "1,250.00 THB Total amount")
    assert row["metrics"]["character_edits"] == 24
    assert row["metrics"]["cer"] == pytest.approx(24 / 25)


def test_one_region_covering_two_references_claims_no_score_until_resolved():
    merged = dict(bbox=[20, 70, 420, 150], text=f"{TEXTS[1]} {TEXTS[2]}")
    result = compare([detection(0), merged, detection(3)])
    assert result["ambiguous"] == 1
    assert [row["status"] for row in result["rows"]] == ["matched", "ambiguous", "ambiguous", "matched"]
    assert result["rows"][1]["metrics"] is None and result["rows"][2]["metrics"] is None
    assert result["spatial_metrics"] is None
    assert [c["reference_id"] for c in result["matches"][1]["candidates"]] == ["gt-1", "gt-2"]
    # The text in detector order is unaffected by how the regions were cut.
    assert result["stored_order_metrics"]["character_edits"] == 0


def test_a_region_that_overlaps_its_reference_by_less_than_half_is_not_paired():
    x1, y1, x2, y2 = BOXES[2]
    displaced = detection(2, bbox=[x1, y1 + 18, x2, y2 + 18])  # 12 of 30 px still overlap
    result = compare([detection(0), detection(1), displaced, detection(3)])
    assert result["rows"][2]["status"] == "missing"
    assert result["matches"][2]["status"] == "extra"
    assert result["overlap_threshold"] == 0.5
    assert (result["missing"], result["extra"]) == (1, 1)


@pytest.mark.parametrize("order", [(3, 2, 1, 0), (1, 3, 0, 2), (0, 2, 1, 3)])
def test_adopting_the_automatic_pairing_as_overrides_changes_no_text_and_no_score(order):
    # The editor's "pair by position" action sends back exactly what the matcher proposed.
    extra = dict(bbox=[20, 400, 200, 430], text="###")
    detections = [detection(i) for i in order] + [extra]
    automatic = compare(detections)
    assert automatic["ambiguous"] == 0
    adopted = compare_with_overrides(
        detections, [dict(box_id=m["id"], reference_id=m["reference_id"]) for m in automatic["matches"]]
    )
    assert [m["status"] for m in adopted["matches"]] == ["manual"] * 4 + ["extra"]
    for key in ("rows", "missing", "extra", "ambiguous", "spatial_metrics", "stored_order_metrics"):
        assert adopted[key] == automatic[key], key
    assert [row["prediction"] for row in adopted["rows"]] == TEXTS


def test_empty_reference_line():
    references = [dict(r, text="") if i == 2 else r for i, r in enumerate(REFERENCES)]
    silent = compare([detection(0), detection(1), detection(2, ""), detection(3)], references)
    assert silent["rows"][2]["metrics"]["character_edits"] == 0
    assert silent["rows"][2]["metrics"]["cer"] == 0.0 and silent["rows"][2]["metrics"]["exact_match"] is True
    noisy = compare([detection(0), detection(1), detection(2, "abc"), detection(3)], references)
    metrics = noisy["rows"][2]["metrics"]
    # Text where the reference is empty: three insertions, CER reported as 1.0 (not infinite).
    assert (metrics["character_edits"], metrics["gt_characters"], metrics["cer"]) == (3, 0, 1.0)


@pytest.mark.parametrize(
    ("prediction", "reference", "edits"),
    [
        ("a  b\r\n c\t d", "a b c d", 0),  # whitespace and line endings collapse
        ("é", "é", 0),  # canonical composition (NFC)
        ("ราคา Prise 100 บาต", "ราคา Price 100 บาท", 2),  # one Latin and one Thai substitution
        ("ab​cd", "abcd", 1),  # v1: a zero-width space is a character
        ("นํ้า", "น้ำ", 2),  # v1: decomposed SARA AM differs
    ],
)
def test_v1_normalization_boundaries(prediction, reference, edits):
    # The last two rows are known limits of v1, not goals. They are pinned because scores were
    # stored with them; canonicalising Thai needs a new contract version, not a silent edit.
    assert compact_comparison(prediction, reference)["character_edits"] == edits


def test_no_score_is_claimed_before_ground_truth_is_confirmed():
    run = NS(id="00000000-0000-0000-0000-000000000001", status="success", archived=False, final_text=GROUND_TRUTH,
             fields=[NS(id="field", field_index=1, diagnostics={"boxes": [detection(i) for i in range(4)]})])
    case = NS(runs=[run], page_width=None, page_height=None, document=NS(width=500, height=500))
    result = compare_spatial(case, SpatialComparison(run_id=run.id, references=REFERENCES))
    assert result["gt_confirmed"] is False
    assert result["spatial_metrics"] is None and result["stored_order_metrics"] is None
    assert all(row["metrics"] is None for row in result["rows"])
    # The detector output is untouched by the comparison.
    assert [box["text"] for box in run.fields[0].diagnostics["boxes"]] == TEXTS


API_LINES = ["บริษัท ซีดีจี", "Total 1,250.00", "วันที่ 7 ธันวาคม", "Tax ID 0105537"]
API_BOXES = [[10, 10 + 40 * i, 290, 35 + 40 * i] for i in range(4)]  # the test page is 300 x 200
API_TRUTH = "\n".join(API_LINES)
API_REFERENCES = [
    dict(id=f"gt-{i}", text=API_LINES[i], roi=dict(zip(("x1", "y1", "x2", "y2"), API_BOXES[i], strict=True)))
    for i in range(4)
]


def api_case(client, document, settings, detections):
    """A full-image case whose latest run returned `detections`, with the GT entered and its boxes saved."""
    from uuid import uuid4

    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    from app.db.models import PipelineRun
    from app.db.models import TestCase as CaseRecord
    from tests.run_config_groups import run_config_groups
    from tests.test_global_layout import PIPELINES

    case = client.post("/api/test-cases", json={"document_id": document["id"], "workflow": "global"}).json()
    root = f"/api/test-cases/{case['id']}"
    field = dict(id=str(uuid4()), field_index=1, source="manual", ground_truth_raw="",
                 roi=dict(x1=0, y1=0, x2=document["width"], y2=document["height"]))
    assert client.put(root + "/global-fields", json=dict(fields=[field], confirmed=True)).status_code == 200
    runs = run_config_groups(client, case["id"], PIPELINES[:1])
    assert [r["status"] for r in runs] == ["success"], runs
    run_id = runs[0]["id"]
    engine = create_engine(settings.database_url.get_secret_value())
    with Session(engine) as session:
        record = session.get(PipelineRun, run_id)
        record.final_text = "\n".join(d["text"] for d in detections)
        record.fields[0].ocr_text = record.final_text
        record.fields[0].diagnostics = {"boxes": detections}
        session.get(CaseRecord, case["id"]).gt_prefill = {"reference_boxes": {field["id"]: [
            dict(bbox=API_BOXES[i], text=API_LINES[i]) for i in range(4)]}}
        session.commit()
    engine.dispose()
    assert client.put(root + "/global-ground-truth", json=dict(
        fields=[dict(id=field["id"], ground_truth_raw=API_TRUTH)], ground_truth_raw=API_TRUTH,
        evaluation_mode="whole_document")).status_code == 200
    return root, field, run_id


def pair_by_position(client, root, run_id):
    """What the editor's "pair by position" action does: the matcher's own answer, sent back as overrides."""
    proposal = client.post(root + "/spatial-comparison", json=dict(run_id=run_id, references=API_REFERENCES, overrides=[]))
    assert proposal.status_code == 200, proposal.text
    proposal = proposal.json()
    return proposal, [dict(box_id=m["id"], reference_id=m["reference_id"]) for m in proposal["matches"]]


def evaluate(client, root, field, run_id):
    response = client.post(root + "/evaluate", json=dict(
        mode="auto", global_field_ids=[field["id"]], require_complete_gt=True, require_spatial_review=True))
    return response, next((r for r in response.json().get("runs", []) if r["id"] == run_id), None)


def review(client, root, run_id):
    response = client.get(root + "/alignment-review")
    assert response.status_code == 200, response.text
    return next(c for c in response.json()["pipelines"] if c["run_id"] == run_id)


def test_position_pairing_adopted_in_the_editor_is_what_evaluation_scores(
    client, document, registered_catalog, settings
):
    # The detector lists the lines bottom to top and adds one region that is not in the document.
    stray = dict(bbox=[10, 170, 120, 195], text="###")
    detections = [dict(bbox=API_BOXES[i], text=API_LINES[i]) for i in (3, 2, 1, 0)] + [stray]
    root, field, run_id = api_case(client, document, settings, detections)
    # Paired by index, as the editor opens: every pair is out of position, scoring is refused.
    assert (review(client, root, run_id)["ready"], review(client, root, run_id)["reason"]) == (False, "mismatch")
    assert evaluate(client, root, field, run_id)[0].status_code == 409

    proposal, adopted = pair_by_position(client, root, run_id)
    assert (proposal["ambiguous"], proposal["missing"], proposal["extra"]) == (0, 0, 1)
    assert [o["reference_id"] for o in adopted] == ["gt-3", "gt-2", "gt-1", "gt-0", None]
    saved = client.put(root + "/full-image-alignment", json=dict(
        run_id=run_id, confirmed_gt=True, references=API_REFERENCES, overrides=adopted))
    assert saved.status_code == 200, saved.text
    stored = client.get(root).json()["full_image_alignment"][run_id]
    assert stored["overrides"] == adopted
    # Lines follow the reference; the stray region is kept after them, not dropped.
    assert stored["prediction"] == API_TRUTH + "\n###"
    assert (review(client, root, run_id)["ready"], review(client, root, run_id)["reason"]) == (True, "gaps_confirmed")

    response, result = evaluate(client, root, field, run_id)
    assert response.status_code == 200, response.text
    expected = compact_comparison(API_TRUTH + "\n###", API_TRUTH)
    assert expected["character_edits"] == 4  # the separator and three characters
    assert result["document_evaluation"]["character_edits"] == 4
    assert result["document_evaluation"]["cer"] == expected["cer"]
    assert result["document_evaluation"]["exact_match"] is False
    # What the model returned is stored as it was returned.
    assert result["final_text"] == "\n".join(d["text"] for d in detections)


def test_a_displaced_region_is_unpaired_not_left_out(client, document, registered_catalog, settings):
    # Four regions for four lines, in order, but the last one sits 20 px too low: it overlaps its
    # line by 5 of 25 px. Paired by index it can never pass the review, whatever is swapped,
    # because it covers no reference. Paired by position it is unpaired: the per-line scores of
    # v1 then charge the uncovered line as deletions and the region's text as insertions,
    # although every character was read correctly. That double charge is a known limit of v1
    # (Stage 5 proposal C2-4), not something this test endorses; it is pinned so that it cannot
    # change unnoticed.
    x1, y1, x2, y2 = API_BOXES[3]
    detections = [dict(bbox=API_BOXES[i], text=API_LINES[i]) for i in range(3)]
    detections.append(dict(bbox=[x1, y1 + 20, x2, y2 + 20], text=API_LINES[3]))
    root, field, run_id = api_case(client, document, settings, detections)
    check = review(client, root, run_id)
    assert (check["ready"], check["reason"], check["mismatch"]) == (False, "mismatch", 1)

    proposal, adopted = pair_by_position(client, root, run_id)
    assert (proposal["ambiguous"], proposal["missing"], proposal["extra"]) == (0, 1, 1)
    assert [o["reference_id"] for o in adopted] == ["gt-0", "gt-1", "gt-2", None]
    assert client.put(root + "/full-image-alignment", json=dict(
        run_id=run_id, confirmed_gt=True, references=API_REFERENCES, overrides=adopted)).status_code == 200
    stored = client.get(root).json()["full_image_alignment"][run_id]
    assert stored["prediction"] == "\n".join(API_LINES[:3]) + "\n\n" + API_LINES[3]
    check = review(client, root, run_id)
    assert (check["ready"], check["reason"], check["missing"], check["extra"]) == (True, "gaps_confirmed", 1, 1)

    response, result = evaluate(client, root, field, run_id)
    assert response.status_code == 200, response.text
    # Whole page: nothing differs, because line breaks collapse to one space and the text is all
    # there in reading order. Per line: the fourth reference line is empty (all deletions) and
    # the region's text stands alone as a fifth line (all insertions).
    assert result["document_evaluation"]["character_edits"] == 0
    assert result["document_evaluation"]["exact_match"] is True
    lines = result["document_evaluation"]["line_evaluations"]
    assert [line["character_edits"] for line in lines] == [0, 0, 0, len(API_LINES[3]), len(API_LINES[3])]
    assert result["final_text"] == "\n".join(API_LINES)
