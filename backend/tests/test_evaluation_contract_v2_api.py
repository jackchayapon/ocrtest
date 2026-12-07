"""Evaluation Contract v2 through the API on the real database: confirm, evaluate, review,
analytics cohort and Excel. The v1 path of the same case stays available and unchanged."""
from io import BytesIO

from openpyxl import load_workbook

from app.services.field_service import compact_comparison
from tests.test_full_image_alignment import setup_case


def _v2(payload, links, extra=()):
    return {**payload, "contract_version": 2, "links": [dict(box_ids=b, reference_ids=r) for b, r in links],
            "extra_box_ids": list(extra)}


def test_v2_text_only_confirmation_scores_the_confirmed_groups_and_is_marked(client, document, registered_catalog, settings):
    root, field, run_id, payload = setup_case(client, document, settings)
    fid = next(r for r in client.get(root).json()["runs"] if r["id"] == run_id)["fields"][0]["id"]
    box = [f"{fid}:{i}" for i in range(3)]  # stored order: B, A, extra
    # gt-2 has no ROI, so geometry is incomplete: C2-5, the detected boxes are proposed in stored
    # order (text-blind) and every pair needs a person.
    preview = client.post(root + "/spatial-comparison", json=_v2(payload, []) | {"links": None})
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["contract_version"] == 2 and not body["geometry_available"]
    assert [p["box_ids"] + p["reference_ids"] for p in body["proposals"]] == [
        [box[0], "gt-0"], [box[1], "gt-1"], [box[2], "gt-2"]]
    assert not body["complete"] and body["document_metrics"] is None
    # Saving with undecided proposals is refused.
    assert client.put(root + "/full-image-alignment", json=_v2(payload, [])).status_code == 422

    # The reviewer pairs by reading the image: B is line 0, A is line 1, "extra" is not a GT line.
    decision = _v2(payload, [([box[1]], ["gt-0"]), ([box[0]], ["gt-1"])], extra=[box[2]])
    response = client.put(root + "/full-image-alignment", json=decision)
    assert response.status_code == 200, response.text
    stored = response.json()["full_image_alignment"][run_id]
    assert stored["contract_version"] == 2 and stored["declared_extra"] == [box[2]]
    assert stored["basis_counts"] == {"manual": 2}
    assert stored["prediction"] == "A\nB\n\nextra" and stored["ground_truth_raw"] == "A\nB\nmissing"

    check = next(c for c in client.get(root + "/alignment-review").json()["pipelines"] if c["run_id"] == run_id)
    assert check["ready"] and check["reason"] == "v2_confirmed" and check["contract_version"] == 2

    evaluated = client.post(root + "/evaluate", json=dict(mode="auto", global_field_ids=[field["id"]], require_complete_gt=True))
    assert evaluated.status_code == 200, evaluated.text
    target = next(r for r in evaluated.json()["runs"] if r["id"] == run_id)
    # Hand count: A/A and B/B are exact; "missing" has no box (7 deletions); "extra" has no GT line
    # (5 insertions). 12 edits over 1 + 1 + 7 GT characters. The four groups in unit order.
    scored = target["document_evaluation"]
    assert (scored["character_edits"], scored["gt_characters"], scored["exact_match"]) == (12, 9, False)
    assert scored["cer"] == 12 / 9 and target["metrics"]["cer"] == 12 / 9
    assert [line["character_edits"] for line in scored["line_evaluations"]] == [0, 0, 7, 5]
    assert (scored["contract_version"], scored["contract_revision"]) == (2, 2)
    # Text sequence, stored OCR order "B A extra" against "A B missing": B>A, A>B, 5 substitutions
    # and 2 deletions in "missing" = 9 / 11. Reported apart; it is not the score.
    assert (scored["sequence_metrics"]["character_edits"], scored["sequence_metrics"]["gt_characters"]) == (9, 11)
    assert target["final_text"] == "B\nA\nextra"  # raw OCR untouched
    for other in evaluated.json()["runs"]:
        if other["id"] != run_id:
            assert "contract_version" not in (other["document_evaluation"] or {})

    # Analytics: the default cohort is v1 and reports the excluded v2 result; the v2 cohort has it.
    v1 = client.get("/api/analytics/summary").json()
    v2 = client.get("/api/analytics/summary", params=dict(contract_version=2)).json()
    assert v1["contract_version"] == 1 and v1["other_contract_results"] >= 1
    assert v2["contract_version"] == 2 and v2["evaluated_results"] == 1

    # Excel: metadata row and a new last summary column; existing columns keep their places.
    runs = [r for r in evaluated.json()["runs"] if r["status"] == "success"]
    excel = client.post(root + "/evaluation-excel", json=dict(
        mode="whole_document", pipeline_ids=[r["pipeline_id"] for r in runs], run_ids=[r["id"] for r in runs],
        revision=client.get(root).json()["updated_at"]))
    assert excel.status_code == 200, excel.text
    sheet = load_workbook(BytesIO(excel.content)).worksheets[0]
    values = [[c for c in row] for row in sheet.iter_rows(values_only=True)]
    meta = next(row for row in values if row[0] == "กติกาการประเมิน")
    assert meta[2].startswith("Evaluation Contract v1 และ v2") and "ห้ามนำมาเฉลี่ยรวม" in meta[2]
    header = next(row for row in values if row and row[0] == "Pipeline" and "Evaluation Contract" in row)
    assert [c for c in header if c][-2:] == ["สถานะ Pipeline", "Evaluation Contract"]

    # Back to v1 for this run: clearing and confirming with v1 removes every v2 marker.
    assert client.delete(root + "/full-image-alignment/" + run_id).status_code == 200
    payload["overrides"] = [dict(box_id=fid + ":0", reference_id="gt-1"), dict(box_id=fid + ":1", reference_id="gt-0"),
                            dict(box_id=fid + ":2", reference_id=None)]
    assert client.put(root + "/full-image-alignment", json=payload).status_code == 200
    evaluated = client.post(root + "/evaluate", json=dict(mode="auto", global_field_ids=[field["id"]], require_complete_gt=True))
    target = next(r for r in evaluated.json()["runs"] if r["id"] == run_id)
    assert "contract_version" not in target["document_evaluation"]
    # v1 on the same pairing keeps the v1 rule: one comparison of "A B extra" with "A B missing",
    # 5 substitutions + 2 deletions = 7 / 11.
    assert target["document_evaluation"]["cer"] == 7 / 11
    assert compact_comparison("A\nB\n\nextra", "A\nB\nmissing")["cer"] == 7 / 11


def test_v2_and_v1_fields_are_rejected_on_the_wrong_contract(client, document, registered_catalog, settings):
    root, _, _, payload = setup_case(client, document, settings)
    assert client.post(root + "/spatial-comparison", json={**payload, "links": []}).status_code == 422
    assert client.post(root + "/spatial-comparison", json={**payload, "extra_box_ids": ["x"]}).status_code == 422
    with_overrides = _v2(payload, []) | {"overrides": [dict(box_id="x", reference_id=None)]}
    assert client.post(root + "/spatial-comparison", json=with_overrides).status_code == 422
