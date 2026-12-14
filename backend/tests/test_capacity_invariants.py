"""Capacity invariants: the owner-set OCR job capacity, end to end.

Owner decision: 80 Fields x 5 Pipelines = 400 work units (was 80 x 3 = 240) must be
accepted, processed and stored completely;
anything above is rejected before any OCR call, job row or result row exists. These tests pin
behaviour; they do not edit any limit.
"""
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.core import config
from app.core.errors import AppError
from app.db.models import GlobalField, OCRField, OCRJob, PipelineRun
from app.db.models import TestCase as CaseRecord
from app.services.test_case_service import TestCaseService
from tests.test_ocr_jobs import pipeline, submit


def test_owner_locked_limits_are_unchanged():
    assert (config.MAX_JOB_FIELDS, config.MAX_JOB_PIPELINES, config.MAX_JOB_UNITS) == (80, 5, 400)
    assert config.MAX_JOB_UNITS == config.MAX_JOB_FIELDS * config.MAX_JOB_PIPELINES
    assert config.WORKLOAD_LIMITS == dict(max_upload_mb=10, max_image_pixels=2_000_000, max_image_dimension=8000,
                                          max_pdf_pages=20, model_gateway_max_response_mb=8, ocr_max_concurrent_tasks=1,
                                          ocr_max_concurrent_fields=1, ocr_gateway_batch_size=16)
    assert (config.MAX_DETECTION_REGIONS, config.MAX_OCR_TEXT_CHARACTERS) == (128, 32768)
    defaults = config.Settings(_env_file=None)
    assert (defaults.ocr_job_max_fields, defaults.max_job_units, defaults.ocr_queue_capacity) == (80, 400, 5)


def test_stale_environment_cannot_expand_job_capacity_or_ceilings(monkeypatch):
    for name, value in {"MAX_JOB_FIELDS": "500", "MAX_JOB_PIPELINES": "9", "MAX_JOB_UNITS": "9000",
                        "OCR_MAX_CONCURRENT_TASKS": "8", "OCR_MAX_CONCURRENT_FIELDS": "8", "OCR_GATEWAY_BATCH_SIZE": "30",
                        "MAX_UPLOAD_MB": "100", "MAX_PDF_PAGES": "5000"}.items():
        monkeypatch.setenv(name, value)
    settings = config.Settings(_env_file=None)
    assert not hasattr(settings, "max_job_fields")
    assert {name: getattr(settings, name) for name in config.WORKLOAD_LIMITS} == config.WORKLOAD_LIMITS
    with pytest.raises(AppError) as error:
        TestCaseService.validate_workload(SimpleNamespace(settings=settings),
                                          SimpleNamespace(workflow="global", global_fields=[object()] * 81), ["a"])
    assert error.value.status_code == 413


def grid(count, width=300, height=200, columns=None):
    columns = columns or (10 if count <= 80 else 20)
    rows = -(-count // columns)
    w, h = width // columns, height // rows
    return [{"id": str(uuid4()), "field_index": i + 1, "source": "manual", "ground_truth_raw": None,
             "roi": {"x1": (i % columns) * w, "y1": (i // columns) * h, "x2": (i % columns + 1) * w, "y2": (i // columns + 1) * h}}
            for i in range(count)]


def global_case(client, document, count):
    case = client.post("/api/test-cases", json={"document_id": document["id"], "workflow": "global"}).json()
    fields = grid(count)
    response = client.put(f"/api/test-cases/{case['id']}/global-fields", json={"fields": fields, "confirmed": True})
    return case, fields, response


def counts(client, case_id):
    with client.app.state.database.session_factory() as session:
        return {
            "jobs": session.scalar(select(func.count()).select_from(OCRJob).where(OCRJob.test_case_id == case_id)),
            "runs": session.scalar(select(func.count()).select_from(PipelineRun).where(PipelineRun.test_case_id == case_id)),
            "fields": session.scalar(select(func.count()).select_from(OCRField).join(PipelineRun)
                                     .where(PipelineRun.test_case_id == case_id)),
        }


def test_80_fields_five_pipelines_complete_with_exactly_400_results(client, document, gateway):
    case, fields, saved = global_case(client, document, 80)
    assert saved.status_code == 200, saved.text
    pipelines = [pipeline(client) for _ in range(5)]
    job = submit(client, case, pipelines)
    deadline, final = time.monotonic() + 900, None
    progress = []
    while time.monotonic() < deadline:
        final = client.get(f"/api/ocr-jobs/{job['job_id']}").json()
        progress.append(final["completed_units"])
        if final["status"] not in ("queued", "running"):
            break
        time.sleep(0.2)
    assert final["status"] == "completed", final
    assert (final["completed_units"], final["failed_units"], final["progress_percent"]) == (400, 0, 100)
    assert progress == sorted(progress)  # monotonic
    results = client.get(f"/api/ocr-jobs/{job['job_id']}/results").json()["runs"]
    assert sorted(run["pipeline_id"] for run in results) == sorted(pipelines)
    expected = {f["id"] for f in fields}
    for run in results:
        ids = [f["global_field_id"] for f in run["fields"]]
        assert len(ids) == 80 and set(ids) == expected  # every Field once, none twice, none missing
        assert all(f["status"] == "success" for f in run["fields"])
    assert counts(client, case["id"]) == {"jobs": 1, "runs": 5, "fields": 400}
    assert sum(call.url.path.endswith("ocr-results") for call in gateway[1]) == 400


def test_81_fields_are_rejected_before_anything_is_stored(client, document, gateway):
    case, _, saved = global_case(client, document, 81)
    assert saved.status_code == 422  # request schema (existing contract)
    detail = client.get(f"/api/test-cases/{case['id']}").json()
    assert detail["global_fields"] == []
    # A historical case that somehow holds 81 Fields is refused at admission, not processed.
    with client.app.state.database.session_factory() as session:
        record = session.get(CaseRecord, case["id"])
        for item in grid(81):
            record.global_fields.append(GlobalField(id=item["id"], field_index=item["field_index"], roi=item["roi"], source="manual"))
        session.commit()
    response = client.post(f"/api/test-cases/{case['id']}/jobs", json={"pipelines": [pipeline(client)], "idempotency_key": "81"})
    assert response.status_code == 413 and "80 Fields" in response.json()["detail"]
    assert counts(client, case["id"]) == {"jobs": 0, "runs": 0, "fields": 0}
    assert gateway[1] == []


def test_six_pipelines_are_rejected_before_anything_is_stored(client, document, gateway):
    case, _, saved = global_case(client, document, 80)
    assert saved.status_code == 200
    ids = [pipeline(client) for _ in range(6)]
    for path, body in ((f"/api/test-cases/{case['id']}/jobs", {"pipelines": ids, "idempotency_key": "six"}),
                       (f"/api/test-cases/{case['id']}/run", {"pipelines": ids})):
        response = client.post(path, json=body)
        assert response.status_code == 422, (path, response.text)  # request schema (existing contract)
    assert counts(client, case["id"]) == {"jobs": 0, "runs": 0, "fields": 0}
    assert gateway[1] == []
    # The case stays usable: five pipelines are accepted afterwards.
    assert client.post(f"/api/test-cases/{case['id']}/jobs",
                       json={"pipelines": ids[:5], "idempotency_key": "five"}).status_code == 202


def test_the_synchronous_endpoint_keeps_its_smaller_budget_and_never_bypasses_the_job_queue(client, document, gateway):
    case, _, saved = global_case(client, document, 9)
    assert saved.status_code == 200
    response = client.post(f"/api/test-cases/{case['id']}/run", json={"pipelines": [pipeline(client) for _ in range(3)]})
    assert response.status_code == 409 and "/jobs" in response.json()["detail"]  # 27 units > 24
    assert counts(client, case["id"]) == {"jobs": 0, "runs": 0, "fields": 0}
    assert gateway[1] == []


def test_field_capacity_is_raised_only_by_the_explicit_setting_and_never_past_the_measured_ceiling(monkeypatch):
    from pydantic import ValidationError
    monkeypatch.setenv("OCR_JOB_MAX_FIELDS", "240")
    settings = config.Settings(_env_file=None)
    assert (settings.ocr_job_max_fields, settings.max_job_units) == (240, 1200)
    for value in (str(config.JOB_FIELDS_CEILING + 1), "0"):
        monkeypatch.setenv("OCR_JOB_MAX_FIELDS", value)
        with pytest.raises(ValidationError):  # refuses to start instead of silently clamping
            config.Settings(_env_file=None)
    monkeypatch.setenv("OCR_JOB_MAX_FIELDS", str(config.JOB_FIELDS_CEILING))
    assert config.Settings(_env_file=None).max_job_units == config.JOB_FIELDS_CEILING * 5


@pytest.fixture
def raised(settings):
    settings.ocr_job_max_fields = 100
    return settings


def test_a_raised_capacity_is_visible_admitted_processed_and_bounded(raised, client, document, gateway):
    limits = client.get("/api/upload-config").json()
    assert (limits["max_job_fields"], limits["max_job_pipelines"], limits["max_job_units"]) == (100, 5, 500)
    over, _, saved = global_case(client, document, 101)
    assert saved.status_code == 422 and "100 Fields" in saved.json()["detail"]
    assert client.get(f"/api/test-cases/{over['id']}").json()["global_fields"] == []
    case, fields, saved = global_case(client, document, 100)
    assert saved.status_code == 200, saved.text
    job = submit(client, case, [pipeline(client)])
    deadline, final = time.monotonic() + 600, None
    while time.monotonic() < deadline:
        final = client.get(f"/api/ocr-jobs/{job['job_id']}").json()
        if final["status"] not in ("queued", "running"):
            break
        time.sleep(0.2)
    assert final["status"] == "completed" and (final["completed_units"], final["failed_units"]) == (100, 0), final
    run = client.get(f"/api/ocr-jobs/{job['job_id']}/results").json()["runs"][0]
    assert sorted(f["global_field_id"] for f in run["fields"]) == sorted(f["id"] for f in fields)
    assert counts(client, case["id"]) == {"jobs": 1, "runs": 1, "fields": 100}
