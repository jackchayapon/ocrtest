"""V3.3: pipeline save contract (BUG-02) and pipeline/provider availability (FEAT-01..03).

Synthetic records only, on the per-test throwaway database.
"""

import pytest
from sqlalchemy import select

from app.db.models import ExternalProvider, PipelineConfig
from tests import test_shared_external_providers as shared
from tests.test_dynamic_pipelines import integrated, model
from tests.test_global_layout import layout
from tests.test_ocr_jobs import submit, wait_job

external = shared.external
encryption = shared.encryption


def custom_model(client, kind, weight, version="5"):
    noun = "detection" if kind == "det" else "recognition"
    response = client.post("/api/pipelines/models", json=model(
        name=f"Synthetic {kind} {weight}", kind=kind, version=version, weight=weight,
        single_path=f"/api/v1/text-{noun}s?version={version}&model={weight}",
        batch_path=f"/api/v1/text-{noun}-batches?version={version}&model={weight}"))
    assert response.status_code == 201, response.text
    return response.json()


def det_rec(det, rec, **changes):
    # Exactly the payload the Settings editor serializes after hydrating an existing
    # DET -> REC pipeline: integrated-only weight fields carry the selected models' weights.
    return {"name": "Synthetic DET REC", "source": "custom", "execution_mode": "det_rec",
            "det_model_id": det["id"], "rec_model_id": rec["id"], "paddle_model_defaults": False,
            "det_version": det["version"], "rec_version": rec["version"], "version": "6",
            "det_weight": det["weight"], "rec_weight": rec["weight"], "enabled": True, **changes}


# BUG-02 -----------------------------------------------------------------------------------

def test_det_rec_pipeline_with_newer_weight_can_be_created_edited_and_resaved(client):
    det = custom_model(client, "det", "baseline", "6")
    rec = custom_model(client, "rec", "thai_ft_v6")
    other = custom_model(client, "rec", "thai_ft_v4")
    created = client.post("/api/pipelines", json=det_rec(det, rec))
    assert created.status_code == 201, created.text
    pid = created.json()["pipeline_id"]

    # Save without changes (the original failure: 422 "Unsupported custom weight").
    unchanged = client.put(f"/api/pipelines/{pid}/definition", json=det_rec(det, rec))
    assert unchanged.status_code == 200, unchanged.text
    # Change the REC model; the stale hydrated weight must not block the save.
    edited = client.put(f"/api/pipelines/{pid}/definition", json=det_rec(det, other, name="Edited"))
    assert edited.status_code == 200, edited.text

    saved = client.get(f"/api/pipelines/{pid}").json()
    assert saved["name"] == "Edited" and saved["execution_mode"] == "det_rec"
    assert saved["det_model_id"] == det["id"] and saved["rec_model_id"] == other["id"]
    assert saved["integrated_options"] is None  # weights come from the model rows
    assert saved["rec_model"]["weight"] == "thai_ft_v4"


def test_integrated_custom_weight_validation_is_not_weakened(client):
    response = client.post("/api/pipelines", json=integrated(rec_weight="thai_ft_v6"))
    assert response.status_code == 422
    assert "Unsupported custom weight" in response.text


def test_name_only_edit_and_toggle_keep_definition(client):
    pid = client.post("/api/pipelines", json=integrated()).json()["pipeline_id"]
    before = client.get(f"/api/pipelines/{pid}").json()
    keys = ("source", "execution_mode", "integrated_options", "det_model_id", "rec_model_id", "engine")
    assert client.put(f"/api/pipelines/{pid}", json={"name": "Renamed", "enabled": True}).status_code == 200
    assert client.put(f"/api/pipelines/{pid}", json={"enabled": False}).status_code == 200
    after = client.get(f"/api/pipelines/{pid}").json()
    assert after["name"] == "Renamed" and after["enabled"] is False
    assert {k: after[k] for k in keys} == {k: before[k] for k in keys}


# FEAT-01..03 ------------------------------------------------------------------------------

def managed_pipeline(client, provider, name, enabled=True):
    response = client.post("/api/external-pipelines", json={
        "pipeline_name": name, "pipeline_enabled": enabled, "provider_id": provider["id"],
        "provider": shared.definition(credential_action="keep", api_key=None)})
    assert response.status_code == 200, response.text
    return response.json()["pipeline_id"]


def listed(client, available=False):
    rows = client.get("/api/pipelines" + ("?available=true" if available else "")).json()
    return {row["pipeline_id"]: row for row in rows}


def toggle_provider(client, provider_id, enabled, **extra):
    return client.put(f"/api/external-providers/{provider_id}/enabled", json={"enabled": enabled, **extra})


@pytest.mark.parametrize("pipeline_on,provider_on,available", [
    (True, True, True), (True, False, False), (False, True, False), (False, False, False)])
def test_availability_matrix(client, encryption, external, document, pipeline_on, provider_on, available):
    provider = shared.create(client)
    pid = managed_pipeline(client, provider, "Matrix", enabled=pipeline_on)
    assert toggle_provider(client, provider["id"], provider_on).status_code == 200
    row = listed(client)[pid]
    assert row["enabled"] is pipeline_on
    assert row["effective_enabled"] is available
    assert row["unavailable_reason"] == (None if available else
                                         "pipeline_disabled" if not pipeline_on else "provider_disabled")
    assert (pid in listed(client, available=True)) is available
    case, _ = layout(client, document)
    response = client.post(f"/api/test-cases/{case['id']}/jobs",
                           json={"pipelines": [pid], "idempotency_key": f"matrix-{pipeline_on}-{provider_on}"})
    assert response.status_code == (202 if available else 409), response.text


def test_provider_toggle_preserves_each_pipeline_state_config_and_credential(client, settings, encryption, external):
    provider = shared.create(client)
    on = managed_pipeline(client, provider, "Dependent on")
    off = managed_pipeline(client, provider, "Dependent off", enabled=False)
    native = client.post("/api/pipelines", json=integrated()).json()["pipeline_id"]
    with client.app.state.database.session_factory() as session:
        record = session.get(ExternalProvider, provider["id"])
        config, credential = dict(record.config), record.encrypted_credential

    disabled = toggle_provider(client, provider["id"], False)
    assert disabled.status_code == 200 and disabled.json()["enabled"] is False
    assert shared.KEY not in disabled.text
    rows = listed(client)
    assert {pid: rows[pid]["effective_enabled"] for pid in (on, off, native)} == {on: False, off: False, native: True}
    assert set(listed(client, available=True)) >= {native} and not {on, off} & set(listed(client, available=True))
    with client.app.state.database.session_factory() as session:
        flags = dict(session.execute(select(PipelineConfig.pipeline_id, PipelineConfig.enabled)
                                     .where(PipelineConfig.pipeline_id.in_([on, off]))).all())
        record = session.get(ExternalProvider, provider["id"])
        assert flags == {on: True, off: False}  # individual states are never overwritten
        assert record.config == config and record.encrypted_credential == credential

    assert toggle_provider(client, provider["id"], True).status_code == 200
    rows = listed(client)
    assert rows[on]["effective_enabled"] is True and rows[off]["effective_enabled"] is False
    assert rows[on]["enabled"] is True and rows[off]["enabled"] is False


def test_pipeline_disable_then_reenable_and_history_is_preserved(client, document):
    case, _ = layout(client, document)
    pid = client.post("/api/pipelines", json=integrated()).json()["pipeline_id"]
    job = submit(client, case, [pid])
    assert wait_job(client, job["job_id"])["status"] == "completed"
    assert client.put(f"/api/pipelines/{pid}", json={"enabled": False}).status_code == 200
    # Hidden from OCR selection, still listed in Settings, history intact.
    assert pid not in listed(client, available=True) and pid in listed(client)
    results = client.get(f"/api/ocr-jobs/{job['job_id']}/results")
    assert results.status_code == 200 and any(run["pipeline_id"] == pid for run in results.json()["runs"])
    stale = client.post(f"/api/test-cases/{case['id']}/jobs", json={"pipelines": [pid], "idempotency_key": "stale"})
    assert stale.status_code == 409 and "disabled" in stale.text
    assert client.put(f"/api/pipelines/{pid}", json={"enabled": True}).status_code == 200
    assert pid in listed(client, available=True)


def test_missing_provider_reference_is_unavailable(client, encryption, external, document):
    provider = shared.create(client)
    pid = managed_pipeline(client, provider, "Orphan")
    with client.app.state.database.session_factory() as session:
        config = session.scalar(select(PipelineConfig).where(PipelineConfig.pipeline_id == pid))
        config.integrated_options = {**config.integrated_options, "provider_id": "managed_" + "0" * 32}
        session.commit()
    client.get("/api/pipelines?fresh=true")
    row = listed(client)[pid]
    assert row["effective_enabled"] is False and row["unavailable_reason"] == "provider_missing"
    case, _ = layout(client, document)
    response = client.post(f"/api/test-cases/{case['id']}/jobs", json={"pipelines": [pid], "idempotency_key": "orphan"})
    assert response.status_code == 409


def test_provider_toggle_conflicts_and_credential_rule(client, encryption, external):
    provider = shared.create(client)
    stale = provider["revision"]
    assert toggle_provider(client, provider["id"], False, revision=stale).status_code == 200
    # A second client still holding the old revision is told to reload, not silently overwritten.
    conflict = toggle_provider(client, provider["id"], True, revision=stale)
    assert conflict.status_code == 409
    # Idempotent repeat of the same target state.
    assert toggle_provider(client, provider["id"], False).status_code == 200
    assert toggle_provider(client, "managed_" + "f" * 32, True).status_code == 404
    keyless = shared.create(client, name="Keyless", auth_mode="none", credential_action="keep", api_key=None, enabled=False)
    assert toggle_provider(client, keyless["id"], True).status_code == 200
    with client.app.state.database.session_factory() as session:
        record = session.get(ExternalProvider, provider["id"])
        record.encrypted_credential = None
        session.commit()
    assert toggle_provider(client, provider["id"], True).status_code == 422


def test_pdf_batch_rejects_unavailable_pipeline(client, png):
    import io

    from PIL import Image
    buffer = io.BytesIO()
    Image.open(io.BytesIO(png)).convert("RGB").save(buffer, "PDF")
    document = client.post("/api/documents", files={"file": ("synthetic.pdf", buffer.getvalue(), "application/pdf")}).json()
    pid = client.post("/api/pipelines", json=integrated(enabled=False)).json()["pipeline_id"]
    response = client.post(f"/api/documents/{document['id']}/run-pages", json={"pages": [1], "pipelines": [pid]})
    assert response.status_code == 409
