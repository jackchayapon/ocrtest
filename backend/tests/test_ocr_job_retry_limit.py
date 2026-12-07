"""Bounded automatic recovery (owner decision D-6): one job is executed at most three
times in total. Only a claim consumes an attempt; a job whose third execution also loses
its lease fails terminally, keeps every committed checkpoint and never blocks the queue."""
import asyncio
import os
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.db.models import OCRField, OCRJob, PipelineRun, now
from app.services.ocr_jobs import (
    LEASE_SECONDS,
    MAX_ATTEMPTS,
    RETRY_EXHAUSTED,
    Checkpoint,
    JobWorker,
    LostLease,
)
from tests.test_global_layout import layout
from tests.test_ocr_jobs import paused_worker, pipeline, submit


def expire(worker, job_id):
    with worker.database.session_factory() as session:
        job = session.get(OCRJob, job_id)
        job.lease_expires_at = now() - timedelta(seconds=1)
        session.commit()


def replacement(worker):
    return JobWorker(worker.database, worker.settings, worker.storage, asyncio.Lock())


def state(worker, job_id):
    with worker.database.session_factory() as session:
        job = session.get(OCRJob, job_id)
        return {k: getattr(job, k) for k in (
            "status", "attempt_count", "error_code", "safe_error_message", "finished_at",
            "lease_owner", "lease_expires_at", "completed_units", "failed_units", "heartbeat_at")}


def crash_after(monkeypatch, field_index):
    """Make the next execution stop like a killed process once ``field_index`` is committed."""
    from app.services.incremental_global import IncrementalGlobalJob
    original = IncrementalGlobalJob.persist

    def interrupt(self, run_id, field, result, **kwargs):
        original(self, run_id, field, result, **kwargs)
        if run_id and field.field_index == field_index:
            raise asyncio.CancelledError()

    monkeypatch.setattr(IncrementalGlobalJob, "persist", interrupt)
    return lambda: monkeypatch.setattr(IncrementalGlobalJob, "persist", original)


def test_policy_constants_are_the_approved_values():
    assert MAX_ATTEMPTS == 3  # initial execution + two automatic recoveries
    assert RETRY_EXHAUSTED == "OCR_JOB_RETRY_EXHAUSTED" and len(RETRY_EXHAUSTED) <= 100


def test_third_execution_is_allowed_and_completes(client, document):
    case, _ = layout(client, document)
    worker, create = paused_worker(client)
    job_id = create(case, [pipeline(client)])
    for attempt in (1, 2):
        assert replacement(worker).claim() == (job_id, None)
        assert state(worker, job_id)["attempt_count"] == attempt
        expire(worker, job_id)
    final_worker = replacement(worker)
    assert final_worker.claim() == (job_id, None)
    assert state(worker, job_id)["attempt_count"] == MAX_ATTEMPTS
    asyncio.run(final_worker.execute(job_id))
    final = client.get(f"/api/ocr-jobs/{job_id}").json()
    assert (final["status"], final["attempt_count"], final["error_code"]) == ("completed", 3, None)
    assert final["max_attempts"] == MAX_ATTEMPTS  # the UI shows "round N of max_attempts"
    assert (final["completed_units"], final["failed_units"]) == (2, 0)


def test_fourth_execution_never_starts_and_checkpoints_survive(client, document, gateway, monkeypatch):
    case, _ = layout(client, document, count=6)
    worker, create = paused_worker(client)
    job_id = create(case, [pipeline(client)])
    # Three executions, each stopping after one more committed field (2, 4, then 5).
    for attempt, stop_at in ((1, 2), (2, 4), (3, 5)):
        runner = replacement(worker)
        assert runner.claim() == (job_id, None)
        restore = crash_after(monkeypatch, stop_at)
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runner.execute(job_id))
        restore()
        current = state(worker, job_id)
        assert (current["status"], current["attempt_count"], current["completed_units"]) == ("running", attempt, stop_at)
        expire(worker, job_id)
    with worker.database.session_factory() as session:
        preserved = set(session.scalars(select(OCRField.id)))
        parent_ids = list(session.get(OCRJob, job_id).run_ids.values())
    assert len(preserved) == 5 and len(parent_ids) == 1
    calls = len(gateway[1])

    assert replacement(worker).claim() == (None, None)  # nothing left to run

    final = state(worker, job_id)
    assert final["status"] == "failed" and final["error_code"] == RETRY_EXHAUSTED
    assert final["attempt_count"] == MAX_ATTEMPTS  # the refused claim is not an attempt
    assert final["finished_at"] is not None
    assert final["lease_owner"] is None and final["lease_expires_at"] is None
    assert (final["completed_units"], final["failed_units"]) == (5, 0)
    assert "3" in final["safe_error_message"] and len(final["safe_error_message"]) <= 255
    assert len(gateway[1]) == calls  # no upstream call was replayed
    with worker.database.session_factory() as session:
        assert set(session.scalars(select(OCRField.id))) == preserved
        parent = session.get(PipelineRun, parent_ids[0])
        assert (parent.status, parent.error_code) == ("error", "OCR_JOB_INCOMPLETE")
        assert session.scalar(select(func.count()).select_from(PipelineRun)) == 1
    # Terminal: later wakeups neither revive nor recount it.
    assert replacement(worker).claim() == (None, None)
    assert state(worker, job_id) == final

    polled = client.get(f"/api/ocr-jobs/{job_id}").json()
    assert (polled["status"], polled["error_code"], polled["attempt_count"]) == ("failed", RETRY_EXHAUSTED, 3)
    assert polled["progress_percent"] == round(100 * 5 / 6, 1) and len(polled["run_ids"]) == 1
    results = client.get(f"/api/ocr-jobs/{job_id}/results")
    assert results.status_code == 200, results.text
    saved = results.json()["runs"][0]
    assert saved["status"] == "error" and len(saved["fields"]) == 5
    assert all(f["status"] == "success" and f["ocr_text"] for f in saved["fields"])


def test_recovery_preserves_partial_success_without_replaying_units(client, document, gateway, monkeypatch):
    import httpx

    case, _ = layout(client, document)
    worker, create = paused_worker(client)
    behavior, _ = gateway
    original, inference = behavior["handler"], []

    def handler(request):
        if request.method == "POST":
            inference.append(request.url.path)
            if len(inference) == 1:  # one permanent upstream failure, before the interruption
                return httpx.Response(422, json={"error": {"code": "MODEL_FAILURE", "message": "synthetic failure"}})
        return original(request)

    behavior["handler"] = handler
    job_id = create(case, [pipeline(client), pipeline(client)])
    first = replacement(worker)
    assert first.claim() == (job_id, None)
    restore = crash_after(monkeypatch, 2)  # stop once the first pipeline's last field is committed
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(first.execute(job_id))
    restore()
    interrupted = state(worker, job_id)
    assert (interrupted["status"], interrupted["attempt_count"]) == ("running", 1)
    assert (interrupted["completed_units"], interrupted["failed_units"]) == (2, 1)

    def unit_calls():
        return sum(path.endswith("/ocr-results") for path in inference)

    assert unit_calls() == 2  # one upstream call per committed unit, the failed one included
    expire(worker, job_id)

    second = replacement(worker)
    assert second.claim() == (job_id, None)
    asyncio.run(second.execute(job_id))
    final = client.get(f"/api/ocr-jobs/{job_id}").json()
    assert (final["status"], final["attempt_count"], final["error_code"]) == ("partial_success", 2, None)
    assert (final["completed_units"], final["failed_units"]) == (4, 1)  # the failure is neither lost nor retried
    # Four units, four upstream calls across both executions: nothing committed was replayed.
    assert unit_calls() == 4


def test_live_third_execution_is_not_interrupted(client, document):
    case, _ = layout(client, document)
    worker, create = paused_worker(client)
    job_id = create(case, [pipeline(client)])
    for _ in range(2):
        assert replacement(worker).claim() == (job_id, None)
        expire(worker, job_id)
    owner = replacement(worker)
    assert owner.claim() == (job_id, None)
    assert replacement(worker).claim() == (None, 10)  # a live lease is respected, not exhausted
    current = state(worker, job_id)
    assert (current["status"], current["attempt_count"], current["error_code"]) == ("running", 3, None)
    asyncio.run(owner.execute(job_id))
    assert state(worker, job_id)["status"] == "completed"


def test_heartbeats_and_checkpoints_do_not_consume_attempts(client, document):
    case, _ = layout(client, document)
    worker, create = paused_worker(client)
    job_id = create(case, [pipeline(client)])
    owner = replacement(worker)
    assert owner.claim() == (job_id, None)
    before = state(worker, job_id)
    for _ in range(MAX_ATTEMPTS + 2):
        owner.heartbeat(job_id)
    with worker.database.session_factory() as session:
        checkpoint = Checkpoint(session, session.get(OCRJob, job_id), owner.owner)
        for _ in range(MAX_ATTEMPTS + 2):
            checkpoint.fence()
        session.commit()
    for _ in range(MAX_ATTEMPTS + 2):
        assert client.get(f"/api/ocr-jobs/{job_id}").json()["status"] == "running"
    after = state(worker, job_id)
    assert after["attempt_count"] == before["attempt_count"] == 1
    assert after["lease_expires_at"] > before["lease_expires_at"] - timedelta(seconds=1)
    assert after["lease_expires_at"] - after["heartbeat_at"] == timedelta(seconds=LEASE_SECONDS)
    asyncio.run(owner.execute(job_id))
    final = state(worker, job_id)
    assert (final["status"], final["attempt_count"]) == ("completed", 1)


def test_exhausted_job_does_not_block_the_queue_and_manual_retry_starts_fresh(client, document, png):
    case, _ = layout(client, document)
    pid = pipeline(client)
    worker, create = paused_worker(client)
    stuck = create(case, [pid], key="stuck-key")
    other_document = client.post("/api/documents", files={"file": ("second.png", png, "image/png")}).json()
    other_case, _ = layout(client, other_document)
    waiting = create(other_case, [pid])
    for _ in range(MAX_ATTEMPTS):
        assert replacement(worker).claim() == (stuck, None)  # FIFO: the older job first
        expire(worker, stuck)

    runner = replacement(worker)
    assert runner.claim() == (waiting, None)  # exhausted and moved on in one claim
    assert state(worker, stuck)["error_code"] == RETRY_EXHAUSTED
    asyncio.run(runner.execute(waiting))
    assert state(worker, waiting)["status"] == "completed"

    # The same idempotency key still names the finished job; a new request is a new job.
    assert create(case, [pid], key="stuck-key") == stuck
    retried = submit(client, case, [pid])
    assert retried["job_id"] != stuck and retried["attempt_count"] in (0, 1)
    retry_worker = replacement(worker)
    claimed, _ = retry_worker.claim()
    if claimed == retried["job_id"]:  # the application's own consumer may already own it
        asyncio.run(retry_worker.execute(claimed))
    from tests.test_ocr_jobs import wait_job
    final = wait_job(client, retried["job_id"])
    assert (final["status"], final["attempt_count"], final["error_code"]) == ("completed", 1, None)
    assert state(worker, stuck)["status"] == "failed"  # history of the failed job is kept


def test_stale_owner_cannot_write_after_exhaustion(client, document):
    case, _ = layout(client, document)
    worker, create = paused_worker(client)
    job_id = create(case, [pipeline(client)])
    owners = []
    for _ in range(MAX_ATTEMPTS):
        owner = replacement(worker)
        assert owner.claim() == (job_id, None)
        owners.append(owner)
        expire(worker, job_id)
    assert replacement(worker).claim() == (None, None)
    for owner in owners:
        with pytest.raises(LostLease):
            owner.heartbeat(job_id)
    with worker.database.session_factory() as session:
        with pytest.raises(LostLease):
            Checkpoint(session, session.get(OCRJob, job_id), owners[-1].owner).fence()
    assert state(worker, job_id)["status"] == "failed"


@pytest.mark.skipif(not os.getenv("TEST_DATABASE_URL"), reason="Isolated local PostgreSQL required")
def test_postgresql_retry_limit_under_concurrent_claims(tmp_path, png, gateway):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    import psycopg
    from fastapi.testclient import TestClient
    from psycopg import sql
    from sqlalchemy.engine import make_url

    from app.core.config import Settings
    from app.main import create_app

    source = make_url(os.environ["TEST_DATABASE_URL"])
    assert source.host in {"localhost", "127.0.0.1"} and source.database.endswith("_test")
    name = "retry_limit_" + uuid4().hex + "_test"
    admin = source.set(drivername="postgresql", database="postgres").render_as_string(hide_password=False)
    with psycopg.connect(admin, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        app = create_app(Settings(
            _env_file=None, database_url=source.set(database=name).render_as_string(hide_password=False),
            storage_path=tmp_path / "uploads", model_gateway_base_url="https://synthetic.invalid",
            model_gateway_api_key="test-only-credential"))
        with TestClient(app) as client:
            document = client.post("/api/documents", files={"file": ("synthetic.png", png, "image/png")}).json()
            case, _ = layout(client, document)
            other = client.post("/api/documents", files={"file": ("second.png", png, "image/png")}).json()
            other_case, _ = layout(client, other)
            pid = pipeline(client)
            worker, create = paused_worker(client)
            stuck, waiting = create(case, [pid]), create(other_case, [pid])
            for attempt in range(1, MAX_ATTEMPTS + 1):
                assert replacement(worker).claim() == (stuck, None)
                assert state(worker, stuck)["attempt_count"] == attempt
                expire(worker, stuck)
            rivals = [replacement(worker) for _ in range(2)]
            barrier = Barrier(2)

            def claim(rival):
                barrier.wait()
                return rival.claim()[0]

            with ThreadPoolExecutor(max_workers=2) as pool:
                claimed = list(pool.map(claim, rivals))
            # Exactly one rival finalizes the exhausted job and takes the next one.
            assert sorted(claimed, key=str) == sorted([None, waiting], key=str)
            exhausted = state(worker, stuck)
            assert (exhausted["status"], exhausted["error_code"], exhausted["attempt_count"]) == (
                "failed", RETRY_EXHAUSTED, MAX_ATTEMPTS)
            winner = rivals[claimed.index(waiting)]
            asyncio.run(winner.execute(waiting))
            done = state(worker, waiting)
            assert (done["status"], done["attempt_count"]) == ("completed", 1)
            with worker.database.session_factory() as session:
                assert session.scalar(select(func.count()).select_from(OCRJob).where(
                    OCRJob.status.in_(("queued", "running")))) == 0
    finally:
        with psycopg.connect(admin, autocommit=True) as conn:
            conn.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))
