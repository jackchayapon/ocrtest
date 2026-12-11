"""A stored pipeline definition changes only when a definition is submitted.

Covers every execution shape the backend accepts. Renaming or disabling a pipeline, and
re-submitting the definition it already has, must leave its type, model assignments and the
request it sends to the Gateway exactly as they were, and must not disturb recorded runs.
"""
import pytest

DEFINITION_KEYS = (
    "source", "execution_mode", "det_model_id", "rec_model_id", "det_model", "rec_model",
    "integrated_options", "engine", "endpoint", "query_params", "request_format", "file_field_name",
)

SHAPES = {
    "custom_det_rec": lambda m: dict(source="custom", execution_mode="det_rec",
                                     det_model_id=m["custom", "det"], rec_model_id=m["custom", "rec"]),
    "custom_rec_only": lambda m: dict(source="custom", execution_mode="rec", rec_model_id=m["custom", "rec"]),
    "custom_integrated": lambda m: dict(source="custom", execution_mode="integrated", version="5",
                                        det_weight="thai_ft_v1", rec_weight="thai_ft_v2"),
    "official_integrated_explicit": lambda m: dict(
        source="official", execution_mode="integrated", paddle_model_defaults=False,
        det_version="5", rec_version="6", det_weight="baseline", rec_weight="baseline"),
    "official_integrated_gateway_defaults": lambda m: dict(
        source="official", execution_mode="integrated", paddle_model_defaults=True),
    "official_det_rec": lambda m: dict(source="official", execution_mode="det_rec",
                                       det_model_id=m["official", "det"], rec_model_id=m["official", "rec"]),
    "official_rec_only": lambda m: dict(source="official", execution_mode="rec", rec_model_id=m["official", "rec"]),
}


def definition(pipeline):
    return {key: pipeline[key] for key in DEFINITION_KEYS}


def registry(client):
    models = {}
    for model in client.get("/api/pipelines/models").json():
        models.setdefault((model["source"], model["kind"]), model["id"])
    return models


def upstream(calls):
    return [(call.method, call.url.path, sorted(call.url.params.multi_items())) for call in calls]


@pytest.mark.parametrize("shape", sorted(SHAPES))
def test_rename_disable_and_identical_definition_keep_every_pipeline_shape(client, case, gateway, shape):
    payload = dict(name=f"Integrity {shape}", **SHAPES[shape](registry(client)))
    created = client.post("/api/pipelines", json=payload)
    assert created.status_code == 201, created.text
    original = created.json()
    pid = original["pipeline_id"]
    assert original["execution_mode"] == payload["execution_mode"] and original["source"] == payload["source"]

    gateway[1].clear()
    first = client.post(f"/api/test-cases/{case['id']}/run", json={"pipelines": [pid]})
    assert first.status_code == 200, first.text
    first_calls = upstream(gateway[1])
    assert first_calls, "the pipeline must reach the Gateway"
    history = client.get(f"/api/test-cases/{case['id']}").json()["runs"]
    assert [run["pipeline_id"] for run in history] == [pid]

    # Presentation / availability edit: the only thing the Settings editor sends when the model
    # selection was not touched.
    renamed = client.put(f"/api/pipelines/{pid}", json={"name": "Renamed", "enabled": False})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "Renamed" and renamed.json()["enabled"] is False
    assert definition(renamed.json()) == definition(original)
    # That route can never carry a type or routing change.
    for forbidden in ({"endpoint": "/api/v1/other"}, {"engine": "custom"}, {"query_params": {"engine": "paddle"}}):
        assert client.put(f"/api/pipelines/{pid}", json=forbidden).status_code == 422
    assert definition(client.get(f"/api/pipelines/{pid}").json()) == definition(original)

    # Submitting the definition it already has is a no-op for the definition.
    resubmitted = client.put(f"/api/pipelines/{pid}/definition", json={**payload, "name": "Renamed again"})
    assert resubmitted.status_code == 200, resubmitted.text
    assert definition(resubmitted.json()) == definition(original)
    assert resubmitted.json()["pipeline_id"] == pid and resubmitted.json()["enabled"] is True

    # Recorded results are untouched and still readable.
    assert client.get(f"/api/test-cases/{case['id']}").json()["runs"] == history
    assert client.get(f"/api/test-cases/{case['id']}/results").status_code == 200

    # The next run sends exactly the same requests as before the edits.
    gateway[1].clear()
    second = client.post(f"/api/test-cases/{case['id']}/run", json={"pipelines": [pid]})
    assert second.status_code == 200, second.text
    assert upstream(gateway[1]) == first_calls
    runs = client.get(f"/api/test-cases/{case['id']}").json()["runs"]
    assert {run["pipeline_id"] for run in runs} == {pid}
    assert {run["pipeline_name"] for run in runs} >= {payload["name"]}, "history keeps the name it ran under"


def test_each_shape_sends_a_distinct_request(client, case, gateway):
    """Guards the test above: the shapes really are different call paths."""
    seen = {}
    for shape in sorted(SHAPES):
        created = client.post("/api/pipelines", json=dict(name=shape, **SHAPES[shape](registry(client))))
        assert created.status_code == 201, created.text
        gateway[1].clear()
        assert client.post(f"/api/test-cases/{case['id']}/run",
                           json={"pipelines": [created.json()["pipeline_id"]]}).status_code == 200
        seen[shape] = upstream(gateway[1])
    assert seen["custom_rec_only"] != seen["custom_det_rec"]
    assert seen["custom_integrated"] != seen["custom_det_rec"]
    assert seen["official_integrated_gateway_defaults"] != seen["official_integrated_explicit"]
    assert seen["official_rec_only"] != seen["official_det_rec"]
    assert all(len(calls) >= 1 for calls in seen.values())
