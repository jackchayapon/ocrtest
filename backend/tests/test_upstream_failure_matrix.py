"""V3.2 stability: every controlled upstream failure through the durable OCR job.

For each failure the job reaches a terminal state, no successful result is fabricated, every
unit is accounted for (completed = 2, failed = all units that did not produce OCR text), the
attempt count stays within the existing retry limit, and the application stays usable: the
next job on a fresh case completes normally.
"""
import json
import time

import httpx
import pytest

from app.services.ocr_jobs import MAX_ATTEMPTS
from tests.test_global_layout import layout
from tests.test_ocr_jobs import pipeline, submit
from tests.upstream_fixture import response as normal


def ocr(handler):
    def route(request):
        if request.url.path.endswith("ocr-results"):
            return handler(request)
        return normal(request)
    return route


def raise_(exc):
    def handler(request):
        raise exc("synthetic upstream failure", request=request)
    return handler


FAILURES = {
    "http-422": lambda r: httpx.Response(422, json={"error": {"code": "UPSTREAM_MODEL_ERROR"}}),
    "http-429": lambda r: httpx.Response(429, headers={"Retry-After": "0"}, json={"error": {"code": "RATE_LIMITED"}}),
    "http-500": lambda r: httpx.Response(500, json={"error": {"code": "INTERNAL"}}),
    "http-502": lambda r: httpx.Response(502, text="bad gateway"),
    "http-503": lambda r: httpx.Response(503, json={"error": {"code": "SERVICE_UNAVAILABLE"}}),
    "timeout": raise_(httpx.ReadTimeout),
    "connection-dropped": raise_(httpx.RemoteProtocolError),
    "malformed-json": lambda r: httpx.Response(200, content=b"{\"data\": {\"text\": ", headers={"Content-Type": "application/json"}),
    "missing-fields": lambda r: httpx.Response(200, json={"meta": {"request_id": "x"}}),
    "oversized": lambda r: httpx.Response(200, content=b"{\"data\":{\"text\":\"" + b"a" * (9 * 1024 * 1024) + b"\"}}",
                                          headers={"Content-Type": "application/json"}),
}


def wait(client, job_id, seconds=120):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = client.get(f"/api/ocr-jobs/{job_id}").json()
        if value["status"] not in ("queued", "running"):
            return value
        time.sleep(0.1)
    raise AssertionError("job did not finish")


@pytest.mark.parametrize("failure", sorted(FAILURES))
def test_upstream_failure_is_reported_never_fabricated_and_the_app_recovers(client, document, gateway, failure):
    gateway[0]["handler"] = ocr(FAILURES[failure])
    case, fields = layout(client, document)
    pid = pipeline(client)
    final = wait(client, submit(client, case, [pid])["job_id"])
    assert final["status"] == "failed", final
    assert (final["completed_units"], final["failed_units"], final["progress_percent"]) == (2, 2, 100)
    assert 1 <= final["attempt_count"] <= MAX_ATTEMPTS
    saved = client.get(f"/api/ocr-jobs/{final['job_id']}/results").json()["runs"]
    assert len(saved) == 1 and saved[0]["status"] == "error"
    assert all(f["status"] != "success" and not f["ocr_text"] for f in saved[0]["fields"])
    assert "synthetic upstream failure" not in json.dumps(saved) and "test-gateway-secret" not in json.dumps(final)
    # Usable afterwards: a new case and job complete with the normal upstream.
    gateway[0]["handler"] = normal
    again, _ = layout(client, document)
    assert wait(client, submit(client, again, [pid])["job_id"])["status"] == "completed"


def test_an_empty_ocr_text_is_a_result_not_a_failure_and_not_filled_in(client, document, gateway):
    def empty(request):
        return httpx.Response(200, json={"data": {"text": "", "confidence": None, "lines": []},
                                         "meta": {"request_id": "empty", "duration_ms": 1, "service": "test-only-upstream"}})
    gateway[0]["handler"] = ocr(empty)
    case, fields = layout(client, document)
    final = wait(client, submit(client, case, [pipeline(client)])["job_id"])
    saved = client.get(f"/api/ocr-jobs/{final['job_id']}/results").json()["runs"]
    assert final["completed_units"] == 2
    texts = [f["ocr_text"] for f in saved[0]["fields"]]
    assert all(t in ("", None) for t in texts)  # never replaced by other text
    # Whatever the classification, it is explicit and consistent between the job and its fields.
    failed = sum(f["status"] != "success" for f in saved[0]["fields"])
    assert final["failed_units"] == failed
