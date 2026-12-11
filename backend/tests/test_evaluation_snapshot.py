"""Compact evaluation snapshots: an evaluation without a confirmed correspondence persists no
text; an aligned one carries the copies the release before V3 reads (rollback compatibility,
ARC-1). Every reader returns what it returned for the self-contained snapshots written by
f0eab16..fd5e43c, and those historical snapshots keep reading exactly as stored."""
import copy

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.db.models import TestCase as CaseRecord
from app.services.evaluation_snapshot import (
    TEXT_KEYS,
    document_texts,
    field_prediction,
    field_uses_alignment,
)
from app.services.field_service import compact_comparison
from tests.test_full_image_alignment import setup_case
from tests.test_global_layout import layout, run

METRICS = ("cer", "wer", "exact_match", "character_edits", "word_edits", "gt_characters", "gt_words")


def database(settings):
    return create_engine(settings.database_url.get_secret_value())


def stored(settings, case_id):
    """Persisted snapshots, read straight from the database."""
    engine = database(settings)
    try:
        with Session(engine) as session:
            case = session.get(CaseRecord, case_id)
            return {r.id: dict(document=copy.deepcopy(r.document_evaluation),
                               fields={f.id: copy.deepcopy(f.evaluation) for f in r.fields},
                               final_text=r.final_text,
                               ocr={f.id: f.ocr_text for f in r.fields},
                               field_gt={f.id: f.ground_truth_raw for f in r.fields})
                    for r in case.runs if not r.archived}
    finally:
        engine.dispose()


def make_self_contained(settings, case_id):
    """Rewrite this test's own rows into the f0eab16..fd5e43c shape (text copied into JSON)."""
    engine = database(settings)
    try:
        with Session(engine) as session:
            case = session.get(CaseRecord, case_id)
            globals_ = {g.id: g for g in case.global_fields}
            for r in case.runs:
                alignment = (case.full_image_alignment or {}).get(r.id)
                if r.document_evaluation:
                    canonical = "\n".join(
                        next((f.ocr_text for f in r.fields if f.global_field_id == g.id), "")
                        for g in sorted(case.global_fields, key=lambda g: g.field_index))
                    r.document_evaluation = {
                        **r.document_evaluation,
                        "prediction": alignment["prediction"] if alignment else canonical,
                        "ground_truth_raw": alignment["ground_truth_raw"] if alignment else case.ground_truth_raw,
                        "alignment_applied": alignment is not None,
                        "line_confidences": (alignment or {}).get("line_confidences"),
                    }
                    flag_modified(r, "document_evaluation")
                for f in r.fields:
                    if f.evaluation:
                        legacy = {k: v for k, v in f.evaluation.items() if k != "alignment_applied"}
                        legacy["prediction"] = alignment["prediction"] if alignment else f.ocr_text
                        legacy["source_ground_truth"] = globals_[f.global_field_id].ground_truth_raw
                        f.evaluation = legacy
                        flag_modified(f, "evaluation")
            session.commit()
    finally:
        engine.dispose()


def read_all(client, root, document, pipeline_ids):
    detail = client.get(root)
    assert detail.status_code == 200, detail.text
    history = client.get("/api/history", params={"document": document["id"]})
    summary = client.get("/api/history", params={"document": document["id"], "view": "summary", "latest": "true"})
    assert history.status_code == 200 and summary.status_code == 200
    insights = {}
    for pipeline_id in pipeline_ids:
        for mode in ("whole_document", "per_field"):
            response = client.get(root + "/error-summary", params={"pipeline_id": pipeline_id, "mode": mode})
            assert response.status_code == 200, response.text
            insights[pipeline_id, mode] = response.json()
    results = client.get(root + "/results")
    assert results.status_code == 200, results.text
    return dict(detail=detail.json(), history=history.json(), summary=summary.json(), insights=insights,
                results=results.json())


def without_text(evaluation):
    return {k: v for k, v in evaluation.items() if k not in TEXT_KEYS and k != "alignment_applied"}


def runs_by_id(payload):
    return {r["id"]: r for r in payload["runs"]}


def test_aligned_snapshot_keeps_the_pre_v3_text_keys_and_every_reader_is_unchanged(
        client, document, registered_catalog, settings, gateway):
    root, field, run_id, payload = setup_case(client, document, settings)
    case_id = root.rsplit("/", 1)[1]
    assert client.put(root + "/full-image-alignment", json=payload).status_code == 200
    alignment = client.get(root).json()["full_image_alignment"][run_id]
    assert alignment["prediction"] == "A\nB\n\nextra" and alignment["ground_truth_raw"] == "A\nB\nmissing"
    evaluated = client.post(root + "/evaluate", json=dict(
        mode="auto", global_field_ids=[field["id"]], require_complete_gt=True))
    assert evaluated.status_code == 200, evaluated.text

    saved = stored(settings, case_id)
    aligned = saved[run_id]
    assert aligned["document"]["alignment_applied"] is True
    # Exactly what fd5e43c stored for an aligned evaluation (its readers index these keys).
    assert {k: aligned["document"][k] for k in ("prediction", "ground_truth_raw", "line_confidences")} == {
        k: alignment[k] for k in ("prediction", "ground_truth_raw", "line_confidences")}
    (field_evaluation,) = aligned["fields"].values()
    assert field_evaluation["alignment_applied"] is True
    assert field_evaluation["prediction"] == alignment["prediction"]
    assert field_evaluation["source_ground_truth"] == "A\nB\nmissing"  # the Field's own GT
    assert "ground_truth_raw" not in field_evaluation and "line_confidences" not in field_evaluation
    expected = compact_comparison(alignment["prediction"], alignment["ground_truth_raw"])
    assert expected["cer"] > 0  # a degenerate all-correct fixture could not detect a wrong source text
    for key in METRICS:
        assert aligned["document"][key] == expected[key], key
        assert field_evaluation[key] == expected[key], key
    for other_id, other in saved.items():
        if other_id != run_id:  # pipelines without a confirmed correspondence stay unaligned
            assert other["document"]["alignment_applied"] is False
            assert not TEXT_KEYS & other["document"].keys()
            assert all("alignment_applied" not in e and not TEXT_KEYS & e.keys() for e in other["fields"].values())

    pipeline_ids = [r["pipeline_id"] for r in evaluated.json()["runs"]]
    compact = read_all(client, root, document, pipeline_ids)
    detail = runs_by_id(compact["detail"])[run_id]
    snapshot = detail["document_evaluation"]
    assert snapshot["prediction"] == alignment["prediction"]
    assert snapshot["ground_truth_raw"] == alignment["ground_truth_raw"]
    assert snapshot["line_confidences"] == alignment["line_confidences"]
    assert snapshot["alignment_applied"] is True and snapshot["spans"] and snapshot["events"]
    assert len(snapshot["line_evaluations"]) == 4
    assert detail["fields"][0]["evaluation"]["prediction"] == alignment["prediction"]
    assert detail["fields"][0]["evaluation"]["spans"]
    assert detail["final_text"] == "B\nA\nextra"  # raw OCR stays untouched
    # Bulk views cannot rebuild aligned text from final_text, so it still accompanies the snapshot.
    for view in ("history", "summary"):
        listed = runs_by_id(compact[view][0])[run_id]["document_evaluation"]
        assert listed["prediction"] == alignment["prediction"], view
        assert listed["ground_truth_raw"] == alignment["ground_truth_raw"], view
        assert "spans" not in listed and "events" not in listed, view
    pipeline_id = detail["pipeline_id"]
    for mode in ("whole_document", "per_field"):
        scope = compact["insights"][pipeline_id, mode]["pipelines"][0]["scopes"][0]
        assert scope["state"] == "ready", (mode, scope["state"])
        assert scope["display_ocr_text"] == alignment["prediction"], mode
        assert scope["metrics"]["cer"] == expected["cer"], mode

    # The same rows in the self-contained f0eab16..fd5e43c shape must read identically.
    make_self_contained(settings, case_id)
    legacy_saved = stored(settings, case_id)[run_id]
    assert TEXT_KEYS - {"source_ground_truth"} <= legacy_saved["document"].keys()
    assert {"prediction", "source_ground_truth"} <= next(iter(legacy_saved["fields"].values())).keys()
    legacy = read_all(client, root, document, pipeline_ids)
    assert legacy["insights"] == compact["insights"]
    assert legacy["history"] == compact["history"] or [
        without_text(r["document_evaluation"]) for r in legacy["history"][0]["runs"]] == [
        without_text(r["document_evaluation"]) for r in compact["history"][0]["runs"]]
    for view in ("detail", "results"):
        old, new = runs_by_id(legacy[view]), runs_by_id(compact[view])
        assert old.keys() == new.keys()
        for key in old:
            assert old[key]["document_evaluation"] == new[key]["document_evaluation"], (view, key)
            assert old[key]["metrics"] == new[key]["metrics"], (view, key)
            for before, after in zip(old[key]["fields"], new[key]["fields"]):
                assert without_text(before["evaluation"]) == without_text(after["evaluation"]), (view, key)
    listed_old = runs_by_id(legacy["history"][0])[run_id]["document_evaluation"]
    listed_new = runs_by_id(compact["history"][0])[run_id]["document_evaluation"]
    assert listed_old == listed_new


def test_unaligned_snapshot_is_lean_and_matches_self_contained_history(
        client, document, registered_catalog, settings, gateway):
    case, fields = layout(client, document, prefill=False)
    root = f"/api/test-cases/{case['id']}"
    runs = run(client, case)
    texts = {}
    for index, item in enumerate(fields):
        prediction = next(f["ocr_text"] for f in runs[0]["fields"] if f["global_field_id"] == item["id"])
        texts[item["id"]] = prediction + (" ผิด" if index == 0 else "")  # one deliberate mismatch
        response = client.put(root + f"/global-fields/{item['id']}/ground-truth",
                              json={"ground_truth_raw": texts[item["id"]]})
        assert response.status_code == 200, response.text
    document_gt = "\n".join(texts[item["id"]] for item in fields)
    assert client.put(root + "/ground-truth", json={"ground_truth_raw": document_gt}).status_code == 200
    for body in ({"mode": "per_field", "global_field_ids": [f["id"] for f in fields]},
                 {"mode": "whole_document", "global_field_ids": []}):
        response = client.post(root + "/evaluate", json=body)
        assert response.status_code == 200, response.text

    saved = stored(settings, case["id"])
    assert len(saved) == len(runs)
    for record in saved.values():
        assert record["document"]["alignment_applied"] is False
        assert not TEXT_KEYS & record["document"].keys()
        assert len(record["fields"]) == len(fields)
        for evaluation in record["fields"].values():
            assert not TEXT_KEYS & evaluation.keys() and "alignment_applied" not in evaluation
        expected = compact_comparison(record["final_text"], document_gt)
        assert all(record["document"][key] == expected[key] for key in METRICS)
    first = saved[runs[0]["id"]]
    assert first["document"]["cer"] > 0 and any(e["cer"] > 0 for e in first["fields"].values())

    pipeline_ids = [r["pipeline_id"] for r in runs]
    compact = read_all(client, root, document, pipeline_ids)
    for record in compact["history"][0]["runs"] + compact["summary"][0]["runs"]:
        assert not TEXT_KEYS & record["document_evaluation"].keys()  # bulk views stay lean
    for record in compact["detail"]["runs"]:
        # final_text is exactly the text the snapshot was scored on (client fallback).
        assert record["document_evaluation"]["prediction"] == record["final_text"]
        assert record["document_evaluation"]["ground_truth_raw"] == document_gt
        assert record["document_evaluation"]["spans"]

    make_self_contained(settings, case["id"])
    legacy = read_all(client, root, document, pipeline_ids)
    assert legacy["insights"] == compact["insights"]
    for view in ("detail", "results"):
        old, new = runs_by_id(legacy[view]), runs_by_id(compact[view])
        for key in old:
            assert old[key]["document_evaluation"] == new[key]["document_evaluation"], (view, key)
            assert old[key]["metrics"] == new[key]["metrics"] and old[key]["field_summary"] == new[key]["field_summary"]
            for before, after in zip(old[key]["fields"], new[key]["fields"]):
                assert before["evaluation"]["prediction"] == after["ocr_text"]
                assert without_text(before["evaluation"]) == without_text(after["evaluation"]), (view, key)
    for view in ("history", "summary"):
        for before, after in zip(legacy[view][0]["runs"], compact[view][0]["runs"]):
            assert before["document_evaluation"]["prediction"] == after["final_text"]
            assert without_text(before["document_evaluation"]) == without_text(after["document_evaluation"])
            assert before["metrics"] == after["metrics"]


def test_compact_snapshot_is_smaller_than_the_self_contained_shape(
        client, document, registered_catalog, settings, gateway):
    import json
    case, fields = layout(client, document, count=6, prefill=False)
    root = f"/api/test-cases/{case['id']}"
    run(client, case)
    gt = "ข้อความ Ground Truth สำหรับวัดขนาด snapshot " * 4
    for item in fields:
        assert client.put(root + f"/global-fields/{item['id']}/ground-truth",
                          json={"ground_truth_raw": gt}).status_code == 200
    assert client.put(root + "/ground-truth", json={"ground_truth_raw": "\n".join([gt] * 6)}).status_code == 200
    assert client.post(root + "/evaluate", json={"mode": "per_field", "global_field_ids": [f["id"] for f in fields]}).status_code == 200
    assert client.post(root + "/evaluate", json={"mode": "whole_document", "global_field_ids": []}).status_code == 200

    def size(records):
        return sum(len(json.dumps(r["document"], ensure_ascii=False).encode()) + sum(
            len(json.dumps(e, ensure_ascii=False).encode()) for e in r["fields"].values()) for r in records.values())

    compact = size(stored(settings, case["id"]))
    make_self_contained(settings, case["id"])
    self_contained = size(stored(settings, case["id"]))
    assert compact < self_contained * 0.6, (compact, self_contained)


def test_text_resolution_rules():
    alignment = {"prediction": "aligned", "ground_truth_raw": "aligned gt", "line_confidences": [0.5, None]}
    compact = {"cer": 0.1, "alignment_applied": True}
    assert document_texts(compact, alignment, "canonical", "case gt") == ("aligned", "aligned gt", [0.5, None])
    # A historical snapshot always wins over current sources.
    historical = {**compact, "prediction": "stored", "ground_truth_raw": "stored gt", "line_confidences": None}
    assert document_texts(historical, alignment, "canonical", "case gt") == ("stored", "stored gt", None)
    # Unaligned: an alignment that exists for the run is ignored; the canonical text is built lazily.
    calls = []
    assert document_texts({"alignment_applied": False}, alignment, lambda: calls.append(1) or "canonical", "case gt") == (
        "canonical", "case gt", None)
    assert calls == [1]
    assert document_texts(historical, None, lambda: pytest.fail("must not build canonical text"), "x")[0] == "stored"
    # Pre-f0eab16 snapshots have neither text nor marker.
    assert document_texts({"cer": 0}, alignment, "canonical", "case gt") == ("canonical", "case gt", None)
    # Defensive: marker without a correspondence falls back instead of failing.
    assert document_texts(compact, None, "canonical", "case gt") == ("canonical", "case gt", None)

    assert field_prediction({"alignment_applied": True}, alignment, "ocr") == "aligned"
    assert field_prediction({"prediction": "stored", "source_ground_truth": "g"}, alignment, "ocr") == "stored"
    assert field_prediction({"cer": 0}, alignment, "ocr") == "ocr"
    assert field_prediction(None, alignment, "ocr") == "ocr"
    assert field_prediction({"alignment_applied": True}, None, "ocr") == "ocr"
    assert field_uses_alignment({"alignment_applied": True}) and field_uses_alignment({"source_ground_truth": ""})
    assert not field_uses_alignment({"cer": 0}) and not field_uses_alignment(None) and not field_uses_alignment({})
