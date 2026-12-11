"""The on-screen preview shows what the Excel file of the same selection contains."""
from uuid import uuid4

import pytest
from sqlalchemy import event

from app.db.models import GlobalField, OCRField, now
from app.db.models import TestCase as Case
from app.services.evaluation_insights_service import EvaluationInsightsService
from app.services.evaluation_sheet import NOT_EXPORTABLE
from app.services.field_service import compact_comparison
from tests.test_character_insights import insights_case as _insights_case
from tests.test_excel_evaluation import selection, workbook

insights_case = _insights_case


def post(client, cid, kind, data):
    return client.post(f"/api/test-cases/{cid}/evaluation-{kind}", json=data)


def preview(client, cid, data):
    response = post(client, cid, "preview", data)
    assert response.status_code == 200, response.text[:200]
    assert response.headers["cache-control"] == "private, no-store"
    return response.json()


def assert_equivalent(client, cid, data):
    """Every cell of the workbook, in order, except the export date, which the preview has no right to show."""
    seen, sheet = preview(client, cid, data), workbook(post(client, cid, "excel", data))
    rows = [[cell.value for cell in row] for row in sheet.iter_rows()]

    def padded(values):
        # The library reads an empty text cell back as None and writes 16 significant digits.
        return [None if v == "" else float(f"{v:.16g}") if isinstance(v, float) else v
                for v in values] + [None] * (14 - len(values))

    labels = [row["label"] for row in seen["metadata"]]
    assert "วันที่ส่งออก" not in labels
    metadata = [padded(list(row.values())) for row in seen["metadata"]]
    end = len(metadata) + 2  # the title row and the export date
    written = [row for row in rows[1:end] if row[0] != "วันที่ส่งออก"]
    detail, summary = seen["detail"], seen["summary"]
    expected = [
        padded([seen["title"]]), *metadata,
        padded([detail["title"]]), padded([c["label"] for c in detail["columns"]]),
        *map(padded, detail["rows"]),
        padded([]), padded([summary["title"]]), padded([c["label"] for c in summary["columns"]]),
        *map(padded, summary["rows"]),
    ]
    assert [rows[0], *written, *rows[end:]] == expected
    for table in (detail, summary):
        assert all(len(row) == len(table["columns"]) for row in table["rows"])
    return seen


def edit(client, cid, change):
    with client.app.state.database.session_factory() as session:
        case = session.get(Case, cid)
        change(session, case)
        session.commit()


@pytest.mark.parametrize("ids", [("first",), ("first", "hidden"), ("hidden", "first")])
@pytest.mark.parametrize("mode", ["per_field", "whole_document"])
def test_preview_equals_the_workbook(client, insights_case, ids, mode):
    cid, gid = insights_case

    def document(session, case):
        for run in case.runs:
            run.document_evaluation = compact_comparison(run.fields[0].ocr_text, case.ground_truth_raw)

    edit(client, cid, document)
    data = selection(client, cid, gid, ids, mode)
    seen = assert_equivalent(client, cid, data)
    assert seen["exportable"] is True and seen["export_notice"] is None
    assert [row[2] for row in seen["detail"]["rows"]] == list(ids)
    assert all("OLD" not in (row[3] or "") and row[2] != "archived" for row in seen["detail"]["rows"])


def test_metric_text_and_whitespace_are_the_stored_ones(client, insights_case):
    """2 edits over 19 characters: 0.1052631578947368, which the screen shows as 10.53%."""
    cid, gid = insights_case
    gt, read = "  บรรทัด ๑\n\tabcdefghi  ", "  บรรทัด ๒\n\tabcdefghX  "

    def text(session, case):
        case.global_fields[0].ground_truth_raw = gt
        for run in case.runs:
            for field in run.fields:
                field.ground_truth_raw, field.ocr_text = gt, read
                field.evaluation = compact_comparison(read, gt)

    edit(client, cid, text)
    seen = assert_equivalent(client, cid, selection(client, cid, gid, ("first",)))
    row = seen["detail"]["rows"][0]
    stored = compact_comparison(read, gt)
    assert row[1] == gt and row[3] == read
    assert row[8] == stored["cer"] and row[9] == stored["wer"]
    assert seen["summary"]["rows"][0][1] == stored["cer"]


def test_exact_stored_cer():
    assert compact_comparison("a" * 17 + "XX", "a" * 19)["cer"] == 0.10526315789473684


def test_partial_and_failed_rows_carry_no_score(client, insights_case):
    cid, gid = insights_case
    ids = []

    def change(session, case):
        for n, status in ((2, "error"), (3, None)):
            extra = GlobalField(field_index=n, roi=dict(x1=0, y1=0, x2=20, y2=20), source="manual",
                                ground_truth_raw=f"GT {n}", confirmed_at=now())
            case.global_fields.append(extra)
            session.flush()
            ids.append(extra.id)
            if status:
                for run in case.runs:
                    run.fields.append(OCRField(global_field_id=extra.id, field_index=n, status=status,
                                               geometry={}, ocr_text="", ground_truth_raw=f"GT {n}",
                                               confirmed_at=now()))

    edit(client, cid, change)
    data = selection(client, cid, gid, ("first",))
    data["field_ids"] = [gid, *ids]
    seen = assert_equivalent(client, cid, data)
    rows = seen["detail"]["rows"]
    assert [row[0] for row in rows] == ["Field 1", "Field 2", "Field 3"]
    assert [row[12] for row in rows] == ["ประเมินสำเร็จ", "Field ประมวลผลล้มเหลว", "ไม่มีผล OCR ของ Field"]
    for row in rows[1:]:
        assert row[4:7] == [None] * 3 and row[8:11] == [None] * 3
    summary = seen["summary"]["rows"][0]
    assert summary[7] == "บางส่วน (Partial)" and summary[8:10] == [1, 3]


@pytest.mark.parametrize("state,label", [
    ("outdated", "ผลประเมินล้าสมัย"), ("unconfirmed", "ยังไม่ยืนยันข้อความจริง"),
    ("mismatch", "รายละเอียดไม่ตรงกับผลประเมินเดิม"),
])
def test_unready_results_open_without_scores_while_excel_refuses(client, insights_case, state, label):
    cid, gid = insights_case

    def change(session, case):
        for run in case.runs:
            for field in run.fields:
                if state == "outdated":
                    field.evaluation = None
                elif state == "unconfirmed":
                    field.confirmed_at = None
                else:
                    field.evaluation = {**field.evaluation, "character_edits": 999}

    edit(client, cid, change)
    data = selection(client, cid, gid, ("first",))
    assert post(client, cid, "excel", data).status_code == 409
    seen = preview(client, cid, data)
    assert seen["exportable"] is False and seen["export_notice"] == NOT_EXPORTABLE
    row, summary = seen["detail"]["rows"][0], seen["summary"]["rows"][0]
    assert row[12] == label and row[4:7] == [None] * 3 and row[8:11] == [None] * 3
    # Not evaluated is not a score of zero.
    assert summary[1:7] == [None] * 6 and summary[7] == "ยังไม่ประเมิน" and summary[10] is None


@pytest.mark.parametrize("mutate,status", [
    ("revision", 409), ("run", 409), ("pipeline", 422), ("field", 422), ("unknown", 422),
])
def test_preview_refuses_the_selections_excel_refuses(client, insights_case, mutate, status):
    cid, gid = insights_case
    data = selection(client, cid, gid, ("first",))
    data.update({"revision": {"revision": "2000-01-01T00:00:00Z"}, "run": {"run_ids": [str(uuid4())]},
                 "pipeline": {"pipeline_ids": ["not-in-case"]}, "field": {"field_ids": [str(uuid4())]},
                 "unknown": {"ocr_text": "untrusted"}}[mutate])
    for kind in ("preview", "excel"):
        assert post(client, cid, kind, data).status_code == status


def test_opening_the_preview_changes_nothing(client, insights_case):
    cid, gid = insights_case
    data = selection(client, cid, gid)
    before, statements = client.get(f"/api/test-cases/{cid}").json(), []

    def capture(conn, cursor, sql, *args):
        statements.append(sql.lstrip().upper())

    engine = client.app.state.database.engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        first, second = preview(client, cid, data), preview(client, cid, data)
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    assert first == second
    assert len(statements) == 8 and all(sql.startswith("SELECT") for sql in statements)
    assert client.get(f"/api/test-cases/{cid}").json() == before
    assert client.get(f"/api/test-cases/{cid}/jobs").json() is None


@pytest.mark.parametrize("mode", ["per_field", "whole_document"])
def test_leaving_out_excerpts_changes_no_count_score_or_explanation(client, insights_case, mode):
    cid, gid = insights_case
    with client.app.state.database.session_factory() as session:
        service = EvaluationInsightsService(session)
        full = service.report(cid, mode=mode, export=True)
        lean = service.report(cid, mode=mode, export=True, details=False)
    for run in full["pipelines"]:
        for scope in run["scopes"]:
            scope["details"] = []
    assert lean == full


def test_preview_names_the_contract_of_every_score_as_the_workbook_does(client, document, registered_catalog, settings):
    """One Pipeline scored by its confirmed correspondence groups (v2), the others by v1."""
    from tests.test_evaluation_contract_v2_api import _v2
    from tests.test_full_image_alignment import setup_case
    root, field, run_id, payload = setup_case(client, document, settings)
    fid = next(r for r in client.get(root).json()["runs"] if r["id"] == run_id)["fields"][0]["id"]
    box = [f"{fid}:{i}" for i in range(3)]
    decision = _v2(payload, [([box[1]], ["gt-0"]), ([box[0]], ["gt-1"])], extra=[box[2]])
    assert client.put(root + "/full-image-alignment", json=decision).status_code == 200
    evaluated = client.post(root + "/evaluate", json=dict(mode="auto", global_field_ids=[field["id"]], require_complete_gt=True))
    assert evaluated.status_code == 200
    case = evaluated.json()
    runs = [r for r in case["runs"] if r["document_evaluation"]]
    target = next(r for r in runs if r["id"] == run_id)
    data = dict(mode="whole_document", pipeline_ids=[r["pipeline_id"] for r in runs], run_ids=[r["id"] for r in runs],
                field_ids=[], revision=client.get(root).json()["updated_at"])
    seen = assert_equivalent(client, case["id"], data)
    assert seen["summary"]["columns"][-1]["label"] == "Evaluation Contract"
    contracts = {row[0]: row[-1] for row in seen["summary"]["rows"]}
    assert contracts == {r["pipeline_name"]: "v2" if r["id"] == run_id else "v1" for r in runs}
    labels = [row["label"] for row in seen["metadata"]]
    assert "Evaluation Contract v2" in labels
    rules = next(row for row in seen["metadata"] if row["label"] == "กติกาการประเมิน")
    assert rules["note"].startswith("Evaluation Contract v")
    assert next(row for row in seen["summary"]["rows"] if row[0] == target["pipeline_name"])[1] == 12 / 9
