"""V3.1 regression for ARC-1: rows written by this release stay readable by the release before
V3 (fd5e43c), and Evaluation Contract v2 results can be withdrawn before a rollback and restored
after it.

The first part runs the reader expressions of fd5e43c (quoted with their source lines) on rows
stored by this release. It complements, and does not replace, the cross-version run with the real
fd5e43c application (docs/rollback-v3.md, "How this was verified").

At the reviewed candidate c86cb8e the aligned snapshot has no ``prediction`` key, so the first
reader raises KeyError (HTTP 500 on error-summary, evaluation-excel and evaluation-report), and a
v2 correspondence makes the alignment review read ``stored["overrides"]``.
"""
import copy
import json

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.db.models import TestCase as CaseRecord
from app.services.character_statistics import character_statistics
from tests.test_full_image_alignment import setup_case
from tests.test_v31_evaluation_v2_api import a06_case


def rows(settings, root):
    """Stored state of one test case, straight from the database."""
    engine = create_engine(settings.database_url.get_secret_value())
    try:
        with Session(engine) as session:
            case = session.get(CaseRecord, root.rsplit("/", 1)[1])
            return dict(
                ground_truth=case.ground_truth_raw, alignment=copy.deepcopy(case.full_image_alignment),
                runs={r.id: dict(document=copy.deepcopy(r.document_evaluation),
                                 metrics=[(m.text_kind, m.cer, m.wer, m.exact_match) for m in r.metric_records],
                                 fields=[dict(evaluation=copy.deepcopy(f.evaluation), ocr_text=f.ocr_text,
                                              ground_truth_raw=f.ground_truth_raw, confirmed=f.confirmed_at is not None)
                                         for f in r.fields]) for r in case.runs})
    finally:
        engine.dispose()


# ---- fd5e43c readers ------------------------------------------------------------------------

def pre_v3_document_scope(case_ground_truth, snapshot, canonical_prediction):
    """evaluation_insights_service.py:232-236 and :389-394 at fd5e43c (whole document)."""
    prediction = canonical_prediction
    if snapshot and snapshot.get("alignment_applied"):
        prediction = snapshot["prediction"]  # :234, KeyError at c86cb8e
    reference = (snapshot or {}).get("ground_truth_raw", case_ground_truth)  # :244
    stats = character_statistics(prediction, reference or "")
    if any(snapshot.get(k) != stats[k] for k in ("character_edits", "gt_characters")):  # :391
        return "alignment_unavailable"
    return "ready"


def pre_v3_field_scope(case_ground_truth, field):
    """evaluation_insights_service.py:268-272 and :391 at fd5e43c (per field)."""
    evaluation = field["evaluation"] or {}
    prediction = evaluation.get("prediction", field["ocr_text"])
    reference = field["ground_truth_raw"] if "source_ground_truth" in evaluation else case_ground_truth
    stats = character_statistics(prediction, reference or "")
    return "alignment_unavailable" if any(
        evaluation.get(k) != stats[k] for k in ("character_edits", "gt_characters")) else "ready"


def pre_v3_alignment_is_confirmed(stored):
    """full_image_alignment.py:83 and :142-146 at fd5e43c: the gate before ``stored["overrides"]``
    is read (review) and before the stored texts are scored with the v1 rule (evaluate)."""
    return bool(stored and stored.get("fixed_gt"))


def evaluate_both_modes(client, root, field):
    for body in (dict(mode="auto", global_field_ids=[field["id"]], require_complete_gt=True),
                 dict(mode="whole_document")):
        response = client.post(root + "/evaluate", json=body)
        assert response.status_code == 200, response.text


def test_v1_aligned_rows_read_as_ready_by_the_pre_v3_readers(client, document, registered_catalog, settings):
    root, field, run_id, payload = setup_case(client, document, settings)
    assert client.put(root + "/full-image-alignment", json=payload).status_code == 200
    evaluate_both_modes(client, root, field)
    state = rows(settings, root)
    run, stored = state["runs"][run_id], state["alignment"][run_id]
    assert pre_v3_alignment_is_confirmed(stored) and "overrides" in stored
    assert pre_v3_document_scope(state["ground_truth"], run["document"], run["fields"][0]["ocr_text"]) == "ready"
    assert pre_v3_field_scope(state["ground_truth"], run["fields"][0]) == "ready"
    # The stored numbers are the v1 numbers: "A B extra" against "A B missing", 7 / 11.
    assert (run["document"]["character_edits"], run["document"]["gt_characters"]) == (7, 11)
    assert "contract_version" not in run["document"]


def test_v2_rows_never_read_as_a_v1_score_by_the_pre_v3_readers(client, registered_catalog, document, settings):
    root, run_id, _, _ = a06_case(client, document, settings)
    assert client.post(root + "/evaluate", json=dict(mode="whole_document")).status_code == 200
    state = rows(settings, root)
    run, stored = state["runs"][run_id], state["alignment"][run_id]
    # Not a v1 confirmation: fd5e43c neither reads v1 keys the correspondence does not have, nor
    # scores its texts with the v1 rule (it answers 409 "confirm again").
    assert not pre_v3_alignment_is_confirmed(stored)
    # The keys are there (no KeyError, no 500) and the counts are the v2 counts (6 / 11), which
    # the v1 rule cannot reproduce: fd5e43c reports the scope as unavailable, not as a score.
    assert pre_v3_document_scope(state["ground_truth"], run["document"], run["fields"][0]["ocr_text"]) == "alignment_unavailable"
    assert (run["document"]["character_edits"], run["document"]["gt_characters"]) == (6, 11)


def session_for(settings):
    engine = create_engine(settings.database_url.get_secret_value())
    return engine, Session(engine)


@pytest.fixture
def v3_rollback():
    from app.services import v3_rollback  # does not exist at c86cb8e
    return v3_rollback


def test_withdraw_removes_only_v2_results_and_restore_puts_them_back(
        client, document, registered_catalog, settings, png, v3_rollback):
    # One v1-aligned case and one v2 case in the same database.
    v1_root, field, v1_run, payload = setup_case(client, document, settings)
    assert client.put(v1_root + "/full-image-alignment", json=payload).status_code == 200
    evaluate_both_modes(client, v1_root, field)
    second = client.post("/api/documents", files={"file": ("second.png", png, "image/png")}).json()
    v2_root, v2_run, _, _ = a06_case(client, second, settings)
    assert client.post(v2_root + "/evaluate", json=dict(mode="whole_document")).status_code == 200
    before = dict(v1=rows(settings, v1_root), v2=rows(settings, v2_root))
    assert client.get("/api/analytics/summary", params=dict(contract_version=2)).json()["evaluated_results"] == 1
    v1_results = client.get("/api/analytics/summary").json()["evaluated_results"]
    assert v1_results >= 1

    engine, session = session_for(settings)
    try:
        assert v3_rollback.summary(session) == dict(test_cases=1, runs=1, scored=1)
        backup = v3_rollback.withdraw(session)
        session.commit()
        assert v3_rollback.summary(session) == dict(test_cases=0, runs=0, scored=0)
    finally:
        session.close()
        engine.dispose()
    backup = json.loads(json.dumps(backup, ensure_ascii=False))  # what the operator keeps is a file

    # v1 results are untouched; the v2 run is "not evaluated" and has no correspondence.
    assert rows(settings, v1_root) == before["v1"]
    withdrawn = rows(settings, v2_root)
    assert not withdrawn["alignment"]
    assert withdrawn["runs"][v2_run]["document"] is None and withdrawn["runs"][v2_run]["metrics"] == []
    assert all(f["evaluation"] is None and not f["confirmed"] for f in withdrawn["runs"][v2_run]["fields"])
    assert withdrawn["ground_truth"] == before["v2"]["ground_truth"]
    assert [f["ocr_text"] for f in withdrawn["runs"][v2_run]["fields"]] == [f["ocr_text"] for f in before["v2"]["runs"][v2_run]["fields"]]
    for version in (1, 2):
        cohort = client.get("/api/analytics/summary", params=dict(contract_version=version)).json()
        assert cohort["evaluated_results"] == (v1_results if version == 1 else 0) and cohort["superseded_results"] == 0
    shown = next(r for r in client.get(v2_root).json()["runs"] if r["id"] == v2_run)
    assert shown["document_evaluation"] is None and not (shown["metrics"] or {}).get("cer")

    engine, session = session_for(settings)
    try:
        report = v3_rollback.restore(session, backup)
        session.commit()
    finally:
        session.close()
        engine.dispose()
    assert [(item["run_id"], item["restored"]) for item in report] == [(v2_run, True)]
    assert rows(settings, v2_root) == before["v2"] and rows(settings, v1_root) == before["v1"]
    assert client.get("/api/analytics/summary", params=dict(contract_version=2)).json()["evaluated_results"] == 1


def test_restore_leaves_a_run_that_changed_after_the_withdrawal(client, registered_catalog, document, settings, v3_rollback):
    root, run_id, _, _ = a06_case(client, document, settings)
    assert client.post(root + "/evaluate", json=dict(mode="whole_document")).status_code == 200
    engine, session = session_for(settings)
    try:
        backup = v3_rollback.withdraw(session)
        session.commit()
    finally:
        session.close()
        engine.dispose()
    # Under the rolled-back release someone calculates the run again (v1, no correspondence).
    assert client.post(root + "/evaluate", json=dict(mode="whole_document")).status_code == 200
    recalculated = rows(settings, root)
    assert "contract_version" not in recalculated["runs"][run_id]["document"]
    engine, session = session_for(settings)
    try:
        report = v3_rollback.restore(session, backup)
        session.commit()
    finally:
        session.close()
        engine.dispose()
    assert report == [dict(run_id=run_id, restored=False, reason="evaluated again after the withdrawal")]
    assert rows(settings, root) == recalculated


def test_command_line_changes_nothing_without_apply(
        client, registered_catalog, document, settings, tmp_path, capsys, v3_rollback):
    root, _, _, _ = a06_case(client, document, settings)
    assert client.post(root + "/evaluate", json=dict(mode="whole_document")).status_code == 200
    before, backup = rows(settings, root), tmp_path / "backup.json"

    v3_rollback.main(["status"], settings=settings)
    assert json.loads(capsys.readouterr().out) == dict(test_cases=1, runs=1, scored=1)
    v3_rollback.main(["withdraw", "--backup", str(backup)], settings=settings)  # dry run
    assert json.loads(capsys.readouterr().out) == dict(applied=False, withdrawn_runs=1)
    assert not backup.exists() and rows(settings, root) == before

    v3_rollback.main(["withdraw", "--backup", str(backup), "--apply"], settings=settings)
    assert json.loads(capsys.readouterr().out) == dict(applied=True, withdrawn_runs=1)
    assert backup.exists() and rows(settings, root) != before
    with pytest.raises(SystemExit):  # an existing backup is never overwritten
        v3_rollback.main(["withdraw", "--backup", str(backup), "--apply"], settings=settings)
    capsys.readouterr()

    v3_rollback.main(["restore", "--backup", str(backup)], settings=settings)  # dry run
    assert json.loads(capsys.readouterr().out) == dict(applied=False, restored=1, skipped={})
    assert rows(settings, root) != before
    v3_rollback.main(["restore", "--backup", str(backup), "--apply"], settings=settings)
    assert json.loads(capsys.readouterr().out) == dict(applied=True, restored=1, skipped={})
    assert rows(settings, root) == before
