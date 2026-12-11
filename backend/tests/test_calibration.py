"""REQ-12 confidence vs correctness: populations kept apart, no invented confidence, held-out
threshold policy, sufficiency rules, read-only endpoint."""
from sqlalchemy import func, select

from app.db.models import Metric, OCRField, PipelineRun
from app.db.models import TestCase as CaseRecord
from app.schemas.contracts import CalibrationFilters
from app.services.calibration_service import (
    MIN_SAMPLES,
    MIN_SPLIT,
    CalibrationService,
    analyse,
    bins,
    is_correct,
    policy,
    quadrants,
    risk_at,
)
from tests.test_analytics_scope import STAMP, add_case, add_run


def test_correctness_definitions_are_explicit():
    assert is_correct({"cer": 0, "exact_match": True}, "exact", 0) is True
    assert is_correct({"cer": 0.01, "exact_match": False}, "exact", 0) is False
    assert is_correct({"cer": 0.04}, "cer_at_most", 0.05) is True
    assert is_correct({"cer": 0.06}, "cer_at_most", 0.05) is False
    assert is_correct({}, "exact", 0) is None  # no score, no sample


def test_quadrants_bins_and_risk():
    samples = [(0.95, True, 0), (0.92, False, 0), (0.5, True, 1), (0.1, False, 1)]
    assert quadrants(samples, 0.9) == {"hc_correct": 1, "hc_incorrect": 1, "lc_correct": 1, "lc_incorrect": 1}
    assert risk_at(samples, 0.9) == (2, 0.5)
    assert risk_at(samples, 1.0) == (0, None)
    table = bins(samples)
    assert len(table) == 10 and sum(b["count"] for b in table) == 4
    top = table[9]
    assert top["count"] == 2 and top["accuracy"] == 0.5 and abs(top["mean_confidence"] - 0.935) < 1e-9
    assert table[3]["accuracy"] is None  # empty bin is not reported as 0 %
    assert bins([(1.0, True, 0)])[9]["count"] == 1  # 1.0 is in the last bin


def test_held_out_policy_chooses_on_one_half_and_reports_the_other():
    # Selection half: errors only below 0.5. Held-out half: errors up to 0.85, so the held-out
    # risk differs from what the selection half promised. That difference must be reported.
    selection = [(i / 100, i >= 50, 0) for i in range(100)]
    held_out = [(i / 100, i >= 86, 1) for i in range(100)]
    result = policy(selection + held_out, 0.0)
    assert result["threshold"] == 0.5
    assert result["evaluation_accepted"] == 50
    assert result["evaluation_risk"] == 36 / 50
    assert policy(selection[:MIN_SPLIT - 1] + held_out, 0.0)["threshold"] is None


def test_small_population_is_descriptive_only():
    report = analyse([(0.9, True, 0)] * 20, unavailable=3, threshold=0.9, target_risk=None)
    assert report["established"] is False and report["not_established_reasons"]
    assert report["samples"] == 23 and report["without_confidence"] == 3
    large = [(0.9 + i % 10 / 100, i % 5 != 0, i % 2) for i in range(MIN_SAMPLES)]
    assert analyse(large, 0, 0.9, None)["established"] is True


def report(session, **overrides):
    filters = CalibrationFilters(**overrides)
    return CalibrationService(session).report(filters, threshold=filters.threshold, definition=filters.correctness,
                                              max_cer=filters.max_cer, target_risk=filters.target_risk)


def test_pipelines_levels_and_missing_confidence_stay_apart(client, document):
    with client.app.state.database.session_factory() as session:
        for i in range(3):
            case = add_case(session, document, day=i)
            add_run(case, "alpha", cer=0.0 if i else 0.2)
            run = add_run(case, "beta", cer=0.0)
            run.confidence = None if i == 0 else 0.4
        per_field = CaseRecord(document_id=document["id"], ground_truth_raw="ก\nข", status="confirmed",
                               workflow="global", evaluation_mode="per_field", created_at=STAMP)
        session.add(per_field)
        session.flush()
        run = PipelineRun(pipeline_id="alpha", pipeline_name="Alpha", status="success", crop_stage="global_fields",
                          confidence=0.7, created_at=STAMP)
        run.metric_records.append(Metric(text_kind="final", cer=0.5, wer=0.5, exact_match=False, created_at=STAMP))
        for index, (confidence, cer) in enumerate([(0.99, 0.0), (0.97, 1.0)], start=1):
            run.fields.append(OCRField(field_index=index, geometry={}, ocr_text="x", confidence=confidence,
                                       ground_truth_raw="ก", confirmed_at=STAMP,
                                       evaluation={"cer": cer, "exact_match": cer == 0, "evaluated_at": STAMP.isoformat()}))
        per_field.runs.append(run)
        session.commit()
        before = session.scalar(select(func.count()).select_from(OCRField)), per_field.ground_truth_raw

        result = report(session)
        keys = {(p["pipeline_id"], p["level"]): p for p in result["populations"]}
        assert set(keys) == {("alpha", "result"), ("beta", "result"), ("alpha", "field")}
        assert keys[("alpha", "result")]["incorrect"] == 1 and keys[("alpha", "result")]["correct"] == 2
        beta = keys[("beta", "result")]
        assert beta["with_confidence"] == 2 and beta["without_confidence"] == 1  # never invented
        field = keys[("alpha", "field")]
        assert field["with_confidence"] == 2  # Field scores, not the run's 0.7
        assert field["quadrants"]["hc_incorrect"] == 1 and field["high_confidence_error_rate"] == 0.5
        assert all(p["established"] is False for p in result["populations"])
        assert result["probabilistic"] is False and "ECE" in result["calibration_metrics_note"]

        assert [p["level"] for p in report(session, level="field")["populations"]] == ["field"]
        assert report(session, contract_version=2)["populations"] == []  # other cohort never mixed in
        lenient = {(p["pipeline_id"], p["level"]): p for p in report(session, correctness="cer_at_most", max_cer=0.25)["populations"]}
        assert lenient[("alpha", "result")]["incorrect"] == 0

        session.expire_all()
        assert (session.scalar(select(func.count()).select_from(OCRField)),
                session.get(CaseRecord, per_field.id).ground_truth_raw) == before


def test_endpoint_validates_and_reads_only(client, document):
    assert client.get("/api/analytics/calibration?threshold=1.5").status_code == 422
    assert client.get("/api/analytics/calibration?correctness=close_enough").status_code == 422
    response = client.get("/api/analytics/calibration?threshold=0.8&target_risk=0.05")
    assert response.status_code == 200
    body = response.json()
    assert body["threshold"] == 0.8 and body["populations"] == [] and body["minimums"]["samples"] == MIN_SAMPLES
