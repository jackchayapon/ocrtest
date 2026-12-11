"""Comparison Summary mode shows /api/matrix. For a cohort of one test case its numbers must be
the ones the Excel export of that test case reports in the "สรุปผลการประเมิน OCR" block."""

import io

import httpx
import pytest
from openpyxl import load_workbook

from tests.test_dynamic_pipelines import integrated
from tests.test_global_layout import layout


def summary_block(content):
    sheet = load_workbook(io.BytesIO(content)).active
    rows = [list(row) for row in sheet.iter_rows(values_only=True)]
    start = next(i for i, row in enumerate(rows) if row[0] == "สรุปผลการประเมิน OCR")
    header = rows[start + 1]
    assert header[:13] == [
        "Pipeline", "CER (%)", "WER (%)", "อ่านผิด", "อ่านเกิน", "อ่านขาดหาย", "ข้อผิดพลาดรวม",
        "สถานะการประเมิน", "Field สำเร็จ", "Field ทั้งหมด", "Exact Match", "Confidence",
        "สถานะ Pipeline",
    ]
    block = {}
    for row in rows[start + 2:]:
        if row[0] is None:
            break
        block[row[0]] = dict(zip(header[:13], row[:13]))
    return block


def test_single_case_matrix_equals_excel_summary_block(client, document, gateway):
    case, fields = layout(client, document)
    root = f"/api/test-cases/{case['id']}"
    ids = []
    for name in ("Summary A", "Summary B"):
        created = client.post("/api/pipelines", json=integrated(name=name))
        assert created.status_code == 201, created.text
        ids.append(created.json()["pipeline_id"])
    # Pipeline A reads the fixture text; pipeline B reads something else with another confidence,
    # so that the two rows cannot be confused with each other.
    assert client.post(root + "/run", json={"pipelines": ids[:1]}).status_code == 200
    polygon = [[2, 3], [50, 3], [50, 30], [2, 30]]
    gateway[0]["handler"] = lambda request: httpx.Response(200, json={"data": {
        "text": "บริษัท ซีดีจี จำกด", "confidence": 0.81,
        "lines": [{"text": "บริษัท ซีดีจี จำกด", "polygon": polygon, "rec_score": 0.81, "det_score": 0.9},
                  {"text": "ABXD", "polygon": [[60, 3], [95, 3], [95, 30], [60, 30]], "rec_score": 0.8, "det_score": 0.9}],
    }, "meta": {"request_id": "summary-b", "duration_ms": 50, "service": "test-only-upstream"}})
    assert client.post(root + "/run", json={"pipelines": ids[1:]}).status_code == 200
    truths = ("บริษัท ซีดีจี จำกัด\nABCD", "บริษัท ซีดีจี จำกัด\nABCE")
    for field, text in zip(fields, truths):
        saved = client.put(root + f"/global-fields/{field['id']}/ground-truth", json={"ground_truth_raw": text})
        assert saved.status_code == 200, saved.text
    # Whole Field stays in sync with the Sub-fields, as the workflow requires before evaluating.
    whole = client.put(root + "/ground-truth", json={"ground_truth_raw": "\n".join(truths), "confirmed": False})
    assert whole.status_code == 200, whole.text
    assert client.put(root + "/evaluation-mode", json={"mode": "per_field"}).status_code == 200
    evaluated = client.post(root + "/evaluate", json={
        "mode": "auto", "global_field_ids": [f["id"] for f in fields], "require_complete_gt": True,
    })
    assert evaluated.status_code == 200, evaluated.text

    matrix = {row["pipeline_id"]: row for row in client.get("/api/matrix").json()}
    assert set(ids) <= set(matrix)
    run_ids = [
        client.get(f"{root}/error-summary?pipeline_id={pid}").json()["pipelines"][0]["run_id"] for pid in ids
    ]
    exported = client.post(root + "/evaluation-excel", json=dict(
        mode="per_field", pipeline_ids=ids, run_ids=run_ids, field_ids=[f["id"] for f in fields],
        revision=client.get(root).json()["updated_at"],
    ))
    assert exported.status_code == 200, exported.text[:300]
    block = summary_block(exported.content)
    assert list(block) == ["Summary A", "Summary B"]

    for pid, name in zip(ids, block):
        row, excel = matrix[pid], block[name]
        # The cohort is exactly this one test case, fully evaluated.
        assert (row["tests"], row["successful_runs"], row["failed_runs"], row["evaluated_runs"]) == (1, 1, 0, 1)
        assert excel["สถานะการประเมิน"] == "ครบ" and excel["สถานะ Pipeline"] == "success"
        assert (excel["Field สำเร็จ"], excel["Field ทั้งหมด"]) == (len(fields), len(fields))
        assert row["cer"] == pytest.approx(excel["CER (%)"], abs=1e-12)
        assert row["wer"] == pytest.approx(excel["WER (%)"], abs=1e-12)
        assert row["exact_match_rate"] == float(excel["Exact Match"])
        assert row["avg_confidence"] == pytest.approx(excel["Confidence"], abs=1e-12)
    # The fixture really separates the pipelines and neither value is a trivial 0 or 1.
    a, b = (matrix[pid] for pid in ids)
    assert 0 < a["cer"] < b["cer"] < 1
    assert a["avg_confidence"] != b["avg_confidence"]
