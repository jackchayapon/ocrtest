"""V3.1 regression for CAL-1: a calibration population holds one unit of observation.

At c86cb8e a population was pipeline x level x document type, with two levels. "result" mixed a
legacy single ROI with a whole document, and "field" mixed a whole page sent as one Field with an
ordinary cropped Field: a bin's share of correct samples then averaged units of different difficulty.

The data below is one pipeline and one document type, with counts chosen by hand:

    unit               samples  confidences        correct
    roi                3        0.95 0.95 0.95     all 3   (short text, always exact)
    document           2        0.95 0.95          none    (long text, never exact)
    field              3        0.95 0.95 0.95     2 of 3
    full_image_field   1        0.95               no

Mixed as before: "result" = 5 samples at 0.95 with 3 correct (60 %), "field" = 4 with 2 correct
(50 %). Kept apart: 100 %, 0 %, 2/3 and 0 %: four populations, four different rates in the same bin.
"""
import pytest

from app.db.models import GlobalField, Metric, OCRField, PipelineRun
from app.db.models import TestCase as CaseRecord
from app.schemas.contracts import CalibrationFilters
from app.services.calibration_service import CalibrationService
from tests.test_analytics_scope import STAMP

PIPELINE = "unit_probe"


def result_case(session, document, *, workflow, roi, exact, confidence=0.95):
    case = CaseRecord(document_id=document["id"], ground_truth_raw="ก", status="confirmed", workflow=workflow,
                      evaluation_mode="whole_document", roi=roi, created_at=STAMP)
    run = PipelineRun(pipeline_id=PIPELINE, pipeline_name="Unit probe", status="success", crop_stage="global_fields",
                      confidence=confidence, created_at=STAMP)
    run.metric_records.append(Metric(text_kind="final", cer=0.0 if exact else 0.5, wer=0.0 if exact else 0.5,
                                     exact_match=exact, created_at=STAMP))
    if workflow == "global":  # an evaluated whole-document result of a Global Layout test (no Fields here)
        case.document_gt_confirmed_at = STAMP
        run.document_evaluation = {"cer": 0.0 if exact else 0.5, "wer": 0.0 if exact else 0.5, "exact_match": exact,
                                   "evaluated_at": STAMP.isoformat()}
    case.runs.append(run)
    session.add(case)


def field_case(session, document, *, rois, exact, confidences=None):
    case = CaseRecord(document_id=document["id"], ground_truth_raw="ก", status="confirmed", workflow="global",
                      evaluation_mode="per_field", created_at=STAMP)
    run = PipelineRun(pipeline_id=PIPELINE, pipeline_name="Unit probe", status="success", crop_stage="global_fields",
                      confidence=0.5, created_at=STAMP)
    run.metric_records.append(Metric(text_kind="final", cer=0.5, wer=0.5, exact_match=False, created_at=STAMP))
    for index, (roi, ok) in enumerate(zip(rois, exact, strict=True), start=1):
        case.global_fields.append(GlobalField(field_index=index, roi=roi, source="manual", ground_truth_raw="ก", confirmed_at=STAMP))
        run.fields.append(OCRField(field_index=index, geometry={}, ocr_text="ก", ground_truth_raw="ก", confirmed_at=STAMP,
                                   confidence=(confidences or [0.95] * len(rois))[index - 1],
                                   evaluation={"cer": 0.0 if ok else 1.0, "exact_match": ok, "evaluated_at": STAMP.isoformat()}))
    case.runs.append(run)
    session.add(case)


def report(session, **overrides):
    filters = CalibrationFilters(pipeline=PIPELINE, **overrides)
    return CalibrationService(session).report(filters, threshold=filters.threshold, definition=filters.correctness,
                                              max_cer=filters.max_cer, target_risk=filters.target_risk)


@pytest.fixture
def seeded(client, document):
    page = dict(x1=0, y1=0, x2=document["width"], y2=document["height"])
    crop = lambda i: dict(x1=10, y1=10 + 30 * i, x2=120, y2=30 + 30 * i)  # noqa: E731
    with client.app.state.database.session_factory() as session:
        for _ in range(3):
            result_case(session, document, workflow="legacy", roi=dict(x1=10, y1=10, x2=120, y2=40), exact=True)
        result_case(session, document, workflow="legacy", roi=None, exact=False)   # legacy, whole page
        result_case(session, document, workflow="global", roi=None, exact=False)   # Global Layout, whole document
        field_case(session, document, rois=[crop(0), crop(1), crop(2)], exact=[True, True, False])
        field_case(session, document, rois=[page], exact=[False])                  # full-image input
        session.commit()
        yield session


def test_one_population_per_unit_of_observation(seeded):
    populations = report(seeded)["populations"]
    # c86cb8e: two populations, (5 samples, 3 correct) and (4 samples, 2 correct).
    assert sorted((p["samples"], p["correct"]) for p in populations) == [(1, 0), (2, 0), (3, 2), (3, 3)]
    by_unit = {p["unit"]: p for p in populations}
    assert set(by_unit) == {"roi", "document", "field", "full_image_field"}
    assert {u: (p["level"], p["samples"], p["correct"], p["incorrect"]) for u, p in by_unit.items()} == {
        "roi": ("result", 3, 3, 0), "document": ("result", 2, 0, 2),
        "field": ("field", 3, 2, 1), "full_image_field": ("field", 1, 0, 1)}
    # The bin that holds 0.95 (the last one) has each unit's own rate, not the mixed 60 % / 50 %.
    rates = {u: (p["bins"][9]["count"], p["bins"][9]["accuracy"]) for u, p in by_unit.items()}
    assert rates == {"roi": (3, 1.0), "document": (2, 0.0), "field": (3, pytest.approx(2 / 3)), "full_image_field": (1, 0.0)}
    assert {u: p["quadrants"]["hc_incorrect"] for u, p in by_unit.items()} == {"roi": 0, "document": 2, "field": 1, "full_image_field": 1}
    # Each says what one sample is, and none is called established on this little data.
    assert all(p["unit_label"].startswith("1 ตัวอย่าง = ") for p in populations)
    assert len({p["unit_label"] for p in populations}) == 4
    assert all(p["established"] is False for p in populations)


def test_level_and_unit_filters(seeded):
    assert sorted(p["unit"] for p in report(seeded, level="result")["populations"]) == ["document", "roi"]
    assert sorted(p["unit"] for p in report(seeded, level="field")["populations"]) == ["field", "full_image_field"]
    only = report(seeded, unit="roi")["populations"]
    assert [(p["unit"], p["samples"]) for p in only] == [("roi", 3)]
    assert report(seeded, unit="roi", level="field")["populations"] == []
    described = report(seeded)["units"]
    assert {u: v["level"] for u, v in described.items()} == {
        "field": "field", "full_image_field": "field", "document": "result", "roi": "result"}


def test_endpoint_carries_the_unit_and_rejects_an_unknown_one(seeded, client):
    body = client.get("/api/analytics/calibration", params=dict(pipeline=PIPELINE, unit="document")).json()
    assert [(p["unit"], p["level"], p["samples"]) for p in body["populations"]] == [("document", "result", 2)]
    assert client.get("/api/analytics/calibration", params=dict(unit="page")).status_code == 422


def test_missing_and_invalid_confidences_are_counted_apart_and_never_used(client, document):
    """CAL-3: None is "not sent"; 95.0, -0.1 and NaN are "not a score in [0, 1]". Neither is a sample."""
    crop = lambda i: dict(x1=10, y1=10 + 30 * i, x2=120, y2=30 + 30 * i)  # noqa: E731
    with client.app.state.database.session_factory() as session:
        field_case(session, document, rois=[crop(i) for i in range(5)], exact=[True] * 5,
                   confidences=[0.9, None, 95.0, -0.1, float("nan")])
        session.commit()
        population, = report(session)["populations"]
    assert (population["samples"], population["with_confidence"], population["without_confidence"]) == (5, 1, 4)
    assert population["without_confidence_reasons"] == {"missing": 1, "invalid": 3}
    assert population["mean_confidence"] == 0.9 and sum(b["count"] for b in population["bins"]) == 1
