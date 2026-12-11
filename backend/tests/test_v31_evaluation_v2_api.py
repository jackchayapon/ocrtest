"""V3.1 regression through the HTTP API and the real database: the v2 document score, every reader
of it (run detail, Error Breakdown, Error Analysis, Excel, analytics cohort) and the handling of a
v2 evaluation stored by the reviewed candidate (scoring revision 1).

Expected values are hand-counted (code points; หนึ่ง = 5, สอง = 3, สาม = 3):

* MET-1  GT หนึ่ง/สอง/สาม, stored OCR หนึ่ง/ขยะขยะ/สาม, detector boxes for lines 1 and 3 only.
         Units = the three OCR lines. สอง -> ขยะขยะ = 3 substitutions + 3 insertions: 6 / 11.
         (c86cb8e scored the two boxes only: 4 / 13.)
* MET-2  GT หนึ่ง/สอง/สาม, boxes หนึ่ง and สอง on their lines, สาม far from every line.
         Line 3 missing = 3 deletions, far box extra = 3 insertions: 6 / 11, no Exact Match.
         The text sequence is identical (0 / 13), which is what c86cb8e stored as the score.
"""
from io import BytesIO

import pytest
from openpyxl import load_workbook
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.db.models import PipelineRun
from app.db.models import TestCase as CaseRecord

GT = ["หนึ่ง", "สอง", "สาม"]
LINE = [[0, 0, 100, 20], [0, 40, 100, 60], [0, 80, 100, 100]]  # page 300 x 200
FAR = [200, 150, 290, 190]


def make_case(client, document, settings, *, ocr_lines, boxes, reference_boxes, gt=GT):
    case = client.post("/api/test-cases", json={"document_id": document["id"], "workflow": "global"}).json()
    root = f"/api/test-cases/{case['id']}"
    field = dict(id="33333333-3333-4333-8333-333333333333", field_index=1, source="manual", ground_truth_raw="",
                 roi=dict(x1=0, y1=0, x2=document["width"], y2=document["height"]))
    assert client.put(root + "/global-fields", json=dict(fields=[field], confirmed=True)).status_code == 200
    response = client.post(root + "/run", json={"pipelines": ["mint"]})
    assert response.status_code == 200, response.text
    run_id = response.json()["runs"][0]["id"]
    engine = create_engine(settings.database_url.get_secret_value())
    with Session(engine) as session:
        run = session.get(PipelineRun, run_id)
        run.final_text = "\n".join(ocr_lines)
        run.fields[0].ocr_text = run.final_text
        run.fields[0].diagnostics = {"boxes": [dict(bbox=bbox, text=text) for text, bbox in boxes]}
        session.get(CaseRecord, case["id"]).gt_prefill = {"reference_boxes": {field["id"]: [
            dict(bbox=bbox, text=text) for text, bbox in reference_boxes]}}
        session.commit()
    engine.dispose()
    text = "\n".join(gt)
    assert client.put(root + "/global-ground-truth", json=dict(
        fields=[dict(id=field["id"], ground_truth_raw=text)], ground_truth_raw=text,
        evaluation_mode="whole_document")).status_code == 200
    references = client.get(root + "/full-image-alignment").json()["references"]
    fid = next(r for r in client.get(root).json()["runs"] if r["id"] == run_id)["fields"][0]["id"]
    return root, run_id, fid, references


def v2(run_id, references, links, extra=()):
    return dict(run_id=run_id, references=references, confirmed_gt=True, contract_version=2,
                links=None if links is None else [dict(box_ids=b, reference_ids=r) for b, r in links],
                extra_box_ids=list(extra))


def evaluate(client, root, run_id):
    response = client.post(root + "/evaluate", json=dict(mode="whole_document"))
    assert response.status_code == 200, response.text
    return next(r for r in response.json()["runs"] if r["id"] == run_id)


def a06_case(client, document, settings):
    """GT line 3 has no detected region; its text is in a region far from every GT line."""
    root, run_id, fid, references = make_case(
        client, document, settings, ocr_lines=GT,
        boxes=[(GT[0], LINE[0]), (GT[1], LINE[1]), (GT[2], FAR)], reference_boxes=list(zip(GT, LINE, strict=True)))
    assert [r["roi"] is not None for r in references] == [True, True, True]
    saved = client.put(root + "/full-image-alignment", json=v2(run_id, references, None))
    assert saved.status_code == 200, saved.text
    stored = saved.json()["full_image_alignment"][run_id]
    assert stored["prediction"] == "หนึ่ง\nสอง\n\nสาม" and stored["ground_truth_raw"] == "หนึ่ง\nสอง\nสาม"
    return root, run_id, fid, references


def test_met1_text_outside_the_detector_boxes_is_scored(client, registered_catalog, document, settings):
    ocr = ["หนึ่ง", "ขยะขยะ", "สาม"]
    root, run_id, fid, references = make_case(
        client, document, settings, ocr_lines=ocr, boxes=[(ocr[0], LINE[0]), (ocr[2], LINE[2])],
        reference_boxes=[(GT[0], LINE[0]), (GT[1], LINE[1])])
    assert [r["roi"] is not None for r in references] == [True, True, False]  # incomplete GT geometry

    preview = client.post(root + "/spatial-comparison", json=v2(run_id, references, None)).json()
    assert preview["prediction_units"] == "ocr_lines" and preview["detector_boxes_incomplete"] is True
    assert [[b["id"], b["text"], b["bbox"]] for b in preview["boxes"]] == [
        ["line:0", "หนึ่ง", None], ["line:1", "ขยะขยะ", None], ["line:2", "สาม", None]]
    assert not preview["complete"] and preview["document_metrics"] is None

    # The decision the candidate accepted (two boxes, the junk line in no unit) is refused.
    partial = v2(run_id, references, [([f"{fid}:0"], ["gt-0"]), ([f"{fid}:1"], ["gt-2"])])
    assert client.put(root + "/full-image-alignment", json=partial).status_code == 422
    assert client.get(root).json()["full_image_alignment"] in (None, {})

    decision = v2(run_id, references, [(["line:0"], ["gt-0"]), (["line:1"], ["gt-1"]), (["line:2"], ["gt-2"])])
    saved = client.put(root + "/full-image-alignment", json=decision)
    assert saved.status_code == 200, saved.text
    stored = saved.json()["full_image_alignment"][run_id]
    assert stored["prediction"] == "หนึ่ง\nขยะขยะ\nสาม" and stored["prediction_units"] == "ocr_lines"

    run = evaluate(client, root, run_id)
    doc = run["document_evaluation"]
    assert (doc["character_edits"], doc["gt_characters"]) == (6, 11)
    assert doc["cer"] == pytest.approx(6 / 11) and run["metrics"]["cer"] == pytest.approx(6 / 11)
    assert (doc["sequence_metrics"]["character_edits"], doc["sequence_metrics"]["gt_characters"]) == (6, 13)
    assert run["final_text"] == "หนึ่ง\nขยะขยะ\nสาม"  # raw OCR output untouched


def test_met2_missing_line_and_extra_box_never_cancel(client, registered_catalog, document, settings):
    root, run_id, _, _ = a06_case(client, document, settings)
    run = evaluate(client, root, run_id)
    doc = run["document_evaluation"]
    assert (doc["character_edits"], doc["gt_characters"], doc["exact_match"]) == (6, 11, False)
    assert doc["cer"] == pytest.approx(6 / 11)
    assert (doc["contract_version"], doc["contract_revision"], doc["scoring"]) == (2, 2, "correspondence_groups")
    assert [line["character_edits"] for line in doc["line_evaluations"]] == [0, 0, 3, 3]
    # The text-sequence comparison is kept, under its own name, and is not the score.
    sequence = doc["sequence_metrics"]
    assert (sequence["character_edits"], sequence["gt_characters"], sequence["exact_match"]) == (0, 13, True)
    # The run-level metric record is the same score.
    assert run["metrics"]["cer"] == pytest.approx(6 / 11) and run["metrics"]["exact_match"] is False
    # Detail view: the error events are the events of the groups and add up to the stored count.
    events = [e for e in doc["events"] if e["error_level"] == "char"]
    assert sorted(e["error_type"] for e in events) == ["deletion"] * 3 + ["insertion"] * 3
    assert "".join(e["ground_truth_unit"] for e in events if e["error_type"] == "deletion") == "สาม"
    assert "".join(e["ocr_unit"] for e in events if e["error_type"] == "insertion") == "สาม"

    # Error Breakdown (per test case).
    summary = client.get(root + "/error-summary", params=dict(pipeline_id=run["pipeline_id"], mode="whole_document"))
    assert summary.status_code == 200, summary.text
    pipeline = summary.json()["pipelines"][0]
    assert pipeline["contract_version"] == 2 and pipeline["scopes"][0]["state"] == "ready"
    totals = pipeline["statistics"]
    assert (totals["substitution"], totals["insertion"], totals["deletion"], totals["character_edits"]) == (0, 3, 3, 6)
    assert pipeline["metrics"]["cer"] == pytest.approx(6 / 11) and pipeline["metrics"]["exact_match"] is False

    # Error Analysis (analytics): the v2 cohort has the six events; the v1 cohort has none of them.
    errors = client.get("/api/analytics/errors", params=dict(contract_version=2, pipeline=run["pipeline_id"])).json()
    assert errors["contract_version"] == 2
    assert sorted((i["error_type"], i["ground_truth_unit"] or i["ocr_unit"], i["count"]) for i in errors["items"]) == sorted(
        [(kind, unit, 1) for kind in ("deletion", "insertion") for unit in "สาม"])
    v1 = client.get("/api/analytics/errors", params=dict(pipeline=run["pipeline_id"])).json()
    assert v1["contract_version"] == 1 and v1["total"] == 0 and v1["other_contract_results"] == 1

    # Excel: the summary row carries the same counts and the contract label.
    excel = client.post(root + "/evaluation-excel", json=dict(
        mode="whole_document", pipeline_ids=[run["pipeline_id"]], run_ids=[run_id],
        revision=client.get(root).json()["updated_at"]))
    assert excel.status_code == 200, excel.text
    rows = list(load_workbook(BytesIO(excel.content)).worksheets[0].iter_rows(values_only=True))
    header = next(i for i, row in enumerate(rows) if row[0] == "Pipeline" and "Evaluation Contract" in row)
    result = rows[header + 1]
    assert result[1] == pytest.approx(6 / 11) and result[3:7] == (0, 3, 3, 6) and result[13] == "v2"
    assert any(row[0] == "Evaluation Contract v2" and "ผลรวมข้อผิดพลาดของทุกกลุ่ม" in row[1] for row in rows)


def test_revision_1_score_is_kept_as_stored_and_left_out_of_every_cohort(client, registered_catalog, document, settings):
    root, run_id, _, _ = a06_case(client, document, settings)
    run = evaluate(client, root, run_id)
    # What c86cb8e stored for this correspondence: one edit distance over the joined text.
    legacy = dict(cer=0.0, wer=0.0, exact_match=True, character_edits=0, word_edits=0, gt_characters=13, gt_words=3,
                  alignment_applied=True, mode="whole_document", contract_version=2,
                  global_field_ids=run["document_evaluation"]["global_field_ids"],
                  evaluated_at=run["document_evaluation"]["evaluated_at"])
    engine = create_engine(settings.database_url.get_secret_value())
    with Session(engine) as session:
        record = session.get(PipelineRun, run_id)
        legacy["gt_words"] = record.document_evaluation["sequence_metrics"]["gt_words"]
        record.document_evaluation = legacy
        for metric in record.metric_records:
            metric.cer, metric.wer, metric.exact_match = 0.0, 0.0, True
        session.commit()
    engine.dispose()

    # Read as stored: the numbers are neither recalculated nor relabelled as the current revision.
    shown = next(r for r in client.get(root).json()["runs"] if r["id"] == run_id)["document_evaluation"]
    assert (shown["character_edits"], shown["gt_characters"], shown["cer"]) == (0, 13, 0.0)
    assert shown["contract_version"] == 2 and "contract_revision" not in shown
    # In no analytics cohort, and reported by both.
    for version in (1, 2):
        cohort = client.get("/api/analytics/summary", params=dict(contract_version=version)).json()
        assert cohort["evaluated_results"] == 0 and cohort["other_contract_results"] == 1, cohort
    pipeline = client.get(root + "/error-summary", params=dict(
        pipeline_id=run["pipeline_id"], mode="whole_document")).json()["pipelines"][0]
    assert pipeline["contract_version"] == 0

    # Recalculating is explicit (the Calculate action) and stores the current revision.
    again = evaluate(client, root, run_id)["document_evaluation"]
    assert (again["character_edits"], again["gt_characters"], again["contract_revision"]) == (6, 11, 2)
    assert client.get("/api/analytics/summary", params=dict(contract_version=2)).json()["evaluated_results"] == 1


def test_stored_v2_correspondence_that_leaves_ocr_text_out_is_stale(client, registered_catalog, document, settings):
    """A v2 correspondence confirmed by c86cb8e for the MET-1 layout covers two of three OCR lines.
    It is not scored again: the review reports it stale and Calculate asks for a new confirmation."""
    ocr = ["หนึ่ง", "ขยะขยะ", "สาม"]
    root, run_id, fid, references = make_case(
        client, document, settings, ocr_lines=ocr, boxes=[(ocr[0], LINE[0]), (ocr[2], LINE[2])],
        reference_boxes=[(GT[0], LINE[0]), (GT[1], LINE[1])])
    case_id = root.rsplit("/", 1)[1]
    engine = create_engine(settings.database_url.get_secret_value())
    with Session(engine) as session:
        session.get(CaseRecord, case_id).full_image_alignment = {run_id: dict(
            contract_version=2, references=references, fixed_gt=True, text_only=True, geometry_available=False,
            links=[dict(box_ids=[f"{fid}:0"], reference_ids=["gt-0"], basis="manual", kind="one_to_one"),
                   dict(box_ids=[f"{fid}:1"], reference_ids=["gt-2"], basis="manual", kind="one_to_one")],
            declared_extra=[], basis_counts={"manual": 2},
            units=[dict(kind="link", reference_ids=["gt-0"], box_ids=[f"{fid}:0"], basis="manual"),
                   dict(kind="missing", reference_ids=["gt-1"], box_ids=[], basis=None),
                   dict(kind="link", reference_ids=["gt-2"], box_ids=[f"{fid}:1"], basis="manual")],
            ground_truth_raw="หนึ่ง\nสอง\nสาม", prediction="หนึ่ง\n\nสาม", source_ground_truth="หนึ่ง\nสอง\nสาม",
            confirmed_at="2026-12-07T00:00:00+00:00", line_confidences=[None, None, None])}
        session.commit()
    engine.dispose()
    check = next(c for c in client.get(root + "/alignment-review").json()["pipelines"] if c["run_id"] == run_id)
    assert not check["ready"] and check["reason"] == "stale_alignment"
    assert client.post(root + "/evaluate", json=dict(mode="whole_document")).status_code == 409
