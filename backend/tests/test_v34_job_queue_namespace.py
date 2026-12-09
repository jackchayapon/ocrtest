"""V3.4: OCR_JOB_QUEUE keeps two versions that share one database from taking each other's jobs.

Staging shares the production database. A worker only claims, recovers and waits for jobs of
its own namespace; the API keeps reporting the plain status. No schema change.
"""
import asyncio
import os
import subprocess
import sys
from datetime import timedelta
from pathlib import Path

from app.db.models import OCRJob, now
from app.services import ocr_jobs
from app.services.ocr_jobs import JobWorker
from tests.test_global_layout import layout
from tests.test_ocr_jobs import paused_worker, pipeline

BACKEND = Path(__file__).resolve().parents[1]


def use_queue(monkeypatch, name):
    queued, running = (f"{name}:queued", f"{name}:running") if name else ("queued", "running")
    monkeypatch.setattr(ocr_jobs, "QUEUED", queued)
    monkeypatch.setattr(ocr_jobs, "RUNNING", running)
    monkeypatch.setattr(ocr_jobs, "ACTIVE", (queued, running))


def stored_status(worker, job_id):
    with worker.database.session_factory() as session:
        return session.get(OCRJob, job_id).status


def test_namespaced_job_is_invisible_to_other_workers_and_completes_in_its_own(client, document, monkeypatch):
    case, _ = layout(client, document)
    pid = pipeline(client)
    worker, create = paused_worker(client)
    use_queue(monkeypatch, "s34")
    jid = create(case, [pid])
    assert stored_status(worker, jid) == "s34:queued"
    assert client.get(f"/api/ocr-jobs/{jid}").json()["status"] == "queued"
    assert create(case, [pid]) == jid  # still one active job per case inside the namespace

    use_queue(monkeypatch, "")  # the other version's worker
    other = JobWorker(worker.database, worker.settings, worker.storage, asyncio.Lock())
    assert other.claim() == (None, None)

    use_queue(monkeypatch, "s34")
    assert worker.claim()[0] == jid
    assert stored_status(worker, jid) == "s34:running"
    assert client.get(f"/api/ocr-jobs/{jid}").json()["status"] == "running"
    use_queue(monkeypatch, "")
    assert other.claim() == (None, None)  # a live namespaced job does not block or get recovered
    with worker.database.session_factory() as session:
        session.get(OCRJob, jid).lease_expires_at = now() - timedelta(seconds=1)
        session.commit()
    assert other.claim() == (None, None)  # not even after its lease expires

    use_queue(monkeypatch, "s34")
    assert worker.claim()[0] == jid  # its own namespace recovers it
    asyncio.run(worker.execute(jid))
    final = client.get(f"/api/ocr-jobs/{jid}").json()
    assert final["status"] == "completed" and final["completed_units"] == 2 and final["failed_units"] == 0
    assert stored_status(worker, jid) == "completed"


def test_namespaced_worker_ignores_plain_jobs(client, document, monkeypatch):
    case, _ = layout(client, document)
    pid = pipeline(client)
    worker, create = paused_worker(client)
    use_queue(monkeypatch, "")
    jid = create(case, [pid])
    assert stored_status(worker, jid) == "queued"
    use_queue(monkeypatch, "s34")
    assert worker.claim() == (None, None)
    use_queue(monkeypatch, "")
    assert worker.claim()[0] == jid


def test_case_guards_span_namespaces(client, document, monkeypatch):
    """One active job per case and the mutation guards also hold across deployments."""
    case, _ = layout(client, document)
    pid = pipeline(client)
    worker, create = paused_worker(client)
    use_queue(monkeypatch, "")  # e.g. a production job on this case
    plain = create(case, [pid])
    use_queue(monkeypatch, "s34")
    response = client.post(f"/api/test-cases/{case['id']}/jobs", json={"pipelines": [pid], "idempotency_key": "other"})
    assert response.status_code == 409, response.text  # not adopted, not a second active job
    assert client.delete(f"/api/test-cases/{case['id']}").status_code == 409
    assert client.put(f"/api/test-cases/{case['id']}/global-fields",
                      json={"fields": [], "confirmed": False}).status_code == 409
    with worker.database.session_factory() as session:
        session.get(OCRJob, plain).status = "completed"
        session.commit()
    staged = create(case, [pid])
    assert stored_status(worker, staged) == "s34:queued"
    use_queue(monkeypatch, "")  # and the reverse direction, for code that has these guards
    assert client.delete(f"/api/test-cases/{case['id']}").status_code == 409
    response = client.post(f"/api/test-cases/{case['id']}/jobs", json={"pipelines": [pid], "idempotency_key": "x"})
    assert response.status_code == 409, response.text
    # Idempotency: the same key within the namespace returns the same job.
    use_queue(monkeypatch, "s34")
    with worker.database.session_factory() as session:
        key = session.get(OCRJob, staged).idempotency_key
    again = client.post(f"/api/test-cases/{case['id']}/jobs", json={"pipelines": [pid], "idempotency_key": key})
    assert again.status_code == 202 and again.json()["job_id"] == staged


def test_default_namespace_keeps_the_existing_statuses():
    env = {k: v for k, v in os.environ.items() if k != "OCR_JOB_QUEUE"}
    code = "from app.services import ocr_jobs as j; print(j.QUEUED, j.RUNNING)"
    out = subprocess.run([sys.executable, "-c", code], cwd=BACKEND, env=env, capture_output=True, text=True, check=True)
    assert out.stdout.split() == ["queued", "running"]
    bad = subprocess.run([sys.executable, "-c", "import app.services.ocr_jobs"], cwd=BACKEND,
                         env=env | {"OCR_JOB_QUEUE": "Bad:Name"}, capture_output=True, text=True)
    assert bad.returncode != 0 and "OCR_JOB_QUEUE" in bad.stderr
