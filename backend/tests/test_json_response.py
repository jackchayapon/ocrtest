import asyncio
import json

import pytest
from starlette.responses import JSONResponse

from app.services import json_response


def test_large_json_is_complete_byte_equivalent_bounded_without_whole_body_buffer():
    value = {"fields": [{"text": 'กิ่ "\\\n ABC 123 ' * 3000, "index": i} for i in range(80)]}
    response = json_response.bounded_json_response(value)
    assert not hasattr(response, 'body')
    chunks = []

    async def consume():
        async for chunk in response.body_iterator:
            assert len(chunk) <= 65536
            chunks.append(chunk)
    asyncio.run(consume())
    body = b"".join(chunks)
    assert body == JSONResponse(value).body
    assert json.loads(body) == value
    assert int(response.headers["content-length"]) == len(body)
    assert response.body_iterator.ag_frame is None


def test_invalid_json_fails_before_success_headers_are_created():
    with pytest.raises(ValueError):
        json_response.bounded_json_response({'text': 'x' * 600000, 'bad': float('nan')})


@pytest.mark.parametrize('after_first_body', [False, True])
def test_disconnect_closes_encoder_even_before_first_chunk(after_first_body):
    from starlette.requests import ClientDisconnect
    response = json_response.bounded_json_response({'text': 'ก' * 600000})

    async def send(message):
        if message['type'] == ('http.response.body' if after_first_body else 'http.response.start'):
            raise OSError('synthetic disconnected client')

    async def receive():
        return {'type': 'http.disconnect'}
    with pytest.raises(ClientDisconnect):
        asyncio.run(response({'type': 'http', 'asgi': {'spec_version': '2.4'}}, receive, send))
    assert response.body_iterator.ag_frame is None


def test_queue_capacity_429_has_bounded_retry_hint(client, document):
    from tests.test_global_layout import layout
    from tests.test_ocr_jobs import paused_worker, pipeline
    pid = pipeline(client)
    _, create = paused_worker(client)
    cases = [layout(client, document)[0] for _ in range(6)]
    for case in cases[:5]:
        create(case, [pid])
    response = client.post('/api/test-cases/'+cases[5]['id']+'/jobs',
                           json={'pipelines': [pid], 'idempotency_key': 'sixth'})
    assert response.status_code == 429 and response.headers['retry-after'] == '5'


def body_of(response):
    chunks = []

    async def consume():
        async for chunk in response.body_iterator:
            assert len(chunk) <= 65536
            chunks.append(chunk)
    asyncio.run(consume())
    return b"".join(chunks)


def detail(seed, size):
    """A run-detail-shaped value: Thai/CJK text, escapes, numbers, nulls, nesting, UUID/datetime."""
    import uuid
    from datetime import datetime, timezone
    return {"id": uuid.UUID(int=seed), "created": datetime(2026, 12, 8, tzinfo=timezone.utc), "cer": seed / 7,
            "events": [{"error_type": "substitution", "ocr_unit": "ก่", "ground_truth_unit": chr(0x20000 + i),
                        "ocr_position": i, "ground_truth_position": None, "flag": i % 2 == 0} for i in range(size)],
            "spans": [{"kind": "equal", "text": 'x\\"\n\t' + "ำ" * (i % 5)} for i in range(size)], "empty": {}, "none": []}


@pytest.mark.parametrize("sizes", [[0], [3], [2000, 1, 40000], [70000, 70000]])
def test_deferred_values_encode_to_exactly_the_bytes_of_the_built_values(sizes):
    """V3.2: a Deferred value is sent byte-for-byte as JSONEncoder writes the built value in place."""
    from fastapi.encoders import jsonable_encoder
    values = [detail(seed, size) for seed, size in enumerate(sizes)]
    expected = JSONResponse(jsonable_encoder({"test_case_id": "c", "runs": values, "tail": [1, {"k": "ข"}]})).body
    built = []

    def build(index):
        built.append(index)
        return detail(index, sizes[index])
    deferred = {"test_case_id": "c", "runs": [json_response.Deferred(lambda i=i: build(i)) for i in range(len(sizes))],
                "tail": [1, {"k": "ข"}]}
    response = json_response.bounded_json_response(deferred)
    assert built == list(range(len(sizes)))  # each value built exactly once, in response order
    body = body_of(response)
    assert body == expected and int(response.headers["content-length"]) == len(body)
    assert built == list(range(len(sizes)))  # sending does not build again
    assert all(d.build is None for d in deferred["runs"])  # the builders (and what they hold) are released


@pytest.mark.parametrize("sizes", [[], [0], [3, 0, 1], [40000], [1, 70000]])
def test_rows_are_written_one_at_a_time_as_the_bytes_of_the_list(sizes):
    from fastapi.encoders import jsonable_encoder
    alive, peak = 0, 0

    class Item(dict):
        def __init__(self, **value):
            nonlocal alive, peak
            super().__init__(**value)
            alive += 1
            peak = max(peak, alive)

        def __del__(self):
            nonlocal alive
            alive -= 1

    def rows(size):
        return (Item(i=i, text="ก่\n" * (i % 7), none=None) for i in range(size))

    def item(size):  # a row that holds rows itself, as a per-line comparison does
        return {"k": "ข", "spans": json_response.Rows(rows(size)), "after": [1]}
    value = {"first": 1, "rows": json_response.Rows(item(size) for size in sizes)}
    eager = {"first": 1, "rows": [{"k": "ข", "spans": [dict(i) for i in rows(size)], "after": [1]} for size in sizes]}
    peak = 0
    response = json_response.bounded_json_response({"run": json_response.Deferred(lambda: value)})
    assert body_of(response) == JSONResponse(jsonable_encoder({"run": eager})).body
    assert peak <= 2  # the row being encoded and the one being built


def test_detail_of_a_run_with_100000_errors_holds_no_event_list():
    """The resource gate's worst document: every Ground Truth character is an error."""
    import tracemalloc
    from types import SimpleNamespace

    from app.services.field_service import compare_field
    truth = "".join(chr(0x20000 + i) for i in range(42_000)) * 2 + "ก" * 16_000
    encoder, size = json_response.response_encoder(), 0
    tracemalloc.start()
    try:
        view = compare_field("SYNTHETIC 123", truth, json_response.Rows)
        tracemalloc.reset_peak()
        for piece in json_response._pieces({"evaluation": view}, encoder):
            size += len(piece)
        held, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert view["character_edits"] == 100_000 and size > 19_000_000
    # Before: 100,000 event and 100,000 span dictionaries, about 70 MB.
    assert peak < 12_000_000, SimpleNamespace(held=held, peak=peak)


def test_deferred_values_nested_inside_a_deferred_value_and_at_the_top():
    inner = {"a": [json_response.Deferred(lambda: {"x": "ก" * 70000}), 2], "b": json_response.Deferred(lambda: None)}
    value = json_response.Deferred(lambda: inner)
    assert body_of(json_response.bounded_json_response(value)) == JSONResponse({"a": [{"x": "ก" * 70000}, 2], "b": None}).body


def test_only_one_deferred_value_is_alive_at_a_time():
    """The point of Deferred: building the next value starts after the previous one was dropped."""
    import gc
    import weakref

    class Big(dict):
        pass
    alive, refs = [], []

    def build():
        gc.collect()
        alive.append(sum(ref() is not None for ref in refs))
        value = Big(text="ก" * 200000)
        refs.append(weakref.ref(value))
        return value
    response = json_response.bounded_json_response({"runs": [json_response.Deferred(build) for _ in range(4)]})
    assert alive == [0, 0, 0, 0]
    assert json.loads(body_of(response)) == {"runs": [{"text": "ก" * 200000}] * 4}


def test_a_failing_deferred_value_fails_before_success_headers_are_created():
    def broken():
        return {"bad": float("nan")}
    with pytest.raises(ValueError):
        json_response.bounded_json_response({"runs": [json_response.Deferred(lambda: {"ok": 1}), json_response.Deferred(broken)]})


def eager_case_body(client, case_id, monkeypatch):
    """Bytes of the V3.1 construction of a detailed test case: nothing deferred or pre-encoded."""
    from app.repositories.benchmark_repository import BenchmarkRepository
    from app.services import serializers
    with client.app.state.database.session_factory() as session:
        record = BenchmarkRepository(session).test_case(case_id)
        runs = [serializers.run_json(r, detail=True) for r in record.runs if not r.archived]
        return JSONResponse(json_response.jsonable_encoder({**serializers.test_case_json(record), "runs": runs})).body, runs


def test_full_image_v1_and_v2_detail_is_byte_identical(client, document, registered_catalog, settings, monkeypatch):
    """Whole-document detail with per-line comparisons, scored by v2 groups (grouped_compare)
    and by v1 (compare_field): the evaluate response equals the eager construction byte for byte."""
    from tests.test_evaluation_contract_v2_api import _v2
    from tests.test_full_image_alignment import setup_case
    root, field, run_id, payload = setup_case(client, document, settings)
    fid = next(r for r in client.get(root).json()["runs"] if r["id"] == run_id)["fields"][0]["id"]
    box = [f"{fid}:{i}" for i in range(3)]
    decision = _v2(payload, [([box[1]], ["gt-0"]), ([box[0]], ["gt-1"])], extra=[box[2]])
    assert client.put(root + "/full-image-alignment", json=decision).status_code == 200
    evaluate = dict(mode="auto", global_field_ids=[field["id"]], require_complete_gt=True)
    v2 = client.post(root + "/evaluate", json=evaluate)
    expected, runs = eager_case_body(client, root.rsplit("/", 1)[1], monkeypatch)
    target = next(r for r in runs if r["id"] == run_id)["document_evaluation"]
    assert target["contract_version"] == 2 and len(target["line_evaluations"]) == 4 and target["events"]
    assert v2.status_code == 200 and v2.content == expected
    assert client.get(root).content == expected[:-1] + b',"source_available":true}'

    assert client.delete(root + "/full-image-alignment/" + run_id).status_code == 200
    payload["overrides"] = [dict(box_id=fid + ":0", reference_id="gt-1"), dict(box_id=fid + ":1", reference_id="gt-0"),
                            dict(box_id=fid + ":2", reference_id=None)]
    assert client.put(root + "/full-image-alignment", json=payload).status_code == 200
    v1 = client.post(root + "/evaluate", json=evaluate)
    expected, runs = eager_case_body(client, root.rsplit("/", 1)[1], monkeypatch)
    target = next(r for r in runs if r["id"] == run_id)["document_evaluation"]
    assert "contract_version" not in target and target["line_evaluations"] and target["spans"]
    assert v1.status_code == 200 and v1.content == expected


def test_every_route_with_deferred_runs_sends_them_through_bounded_json_response():
    """Deferred runs are encodable only by bounded_json_response; FastAPI's own encoder would 500."""
    import ast
    from pathlib import Path
    routes = Path(json_response.__file__).resolve().parents[1] / "api" / "routes"
    found = 0
    for path in routes.glob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for function in (n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef | ast.AsyncFunctionDef)):
            calls = [n for n in ast.walk(function) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)]
            deferred = [c for c in calls if c.func.id == "detailed_runs" or (c.func.id == "test_case_json" and any(
                k.arg == "detail" and getattr(k.value, "value", False) is True for k in c.keywords))]
            if deferred:
                found += 1
                assert any(c.func.id == "bounded_json_response" for c in calls), f"{path.name}:{function.name}"
                assert all(not isinstance(n, ast.Return) or (isinstance(n.value, ast.Call) and getattr(
                    n.value.func, "id", None) == "bounded_json_response") for n in ast.walk(function)), function.name
    assert found >= 6  # confirm/clear alignment, detail, evaluate, results, job results


def test_evaluate_builds_the_detail_of_one_run_at_a_time(client, document, monkeypatch):
    """V3.2 regression (Mismatch workload: ~140 MB of Python objects for three runs held together).
    Through the real route: when a run's detailed view is built, no earlier run's view is alive."""
    import gc
    import weakref

    from app.services import serializers
    from tests.test_global_layout import layout
    from tests.test_ocr_jobs import pipeline, submit, wait_job
    case, fields = layout(client, document)
    job = submit(client, case, [pipeline(client) for _ in range(3)])
    assert wait_job(client, job["job_id"])["status"] == "completed"
    root = f"/api/test-cases/{case['id']}"
    assert client.put(root + "/ground-truth", json={"ground_truth_raw": "ABC\nกิ่ง"}).status_code == 200

    class Tracked(dict):
        pass
    original, alive, refs = serializers.run_json, [], []

    def tracked(record, detail=False, **kwargs):
        value = original(record, detail, **kwargs)
        if not detail:
            return value
        gc.collect()
        alive.append(sum(ref() is not None for ref in refs))
        value = Tracked(value)
        refs.append(weakref.ref(value))
        return value
    monkeypatch.setattr(serializers, "run_json", tracked)
    response = client.post(root + "/evaluate", json={"mode": "whole_document", "global_field_ids": []})
    assert response.status_code == 200 and len(response.json()["runs"]) == 3
    assert alive == [0, 0, 0]


def test_detail_routes_send_the_same_bytes_as_the_eager_run_view(client, document, monkeypatch):
    """Every route that sends detailed runs sends the bytes the V3.1 eager construction encodes to,
    with per-field and whole-document character detail present."""
    from app.repositories.benchmark_repository import BenchmarkRepository
    from app.services.serializers import run_json, test_case_json
    from tests.test_global_layout import layout
    from tests.test_ocr_jobs import pipeline, submit, wait_job
    case, fields = layout(client, document)
    job = submit(client, case, [pipeline(client), pipeline(client)])
    assert wait_job(client, job["job_id"])["status"] == "completed"
    root = f"/api/test-cases/{case['id']}"
    for field, truth in zip(fields, ("ABC กิ่ง", "ทดสอบ 123"), strict=True):
        assert client.put(root + f"/global-fields/{field['id']}/ground-truth", json={"ground_truth_raw": truth}).status_code == 200
    evaluated = client.post(root + "/evaluate", json={"mode": "per_field", "global_field_ids": [f["id"] for f in fields]})
    assert client.put(root + "/ground-truth", json={"ground_truth_raw": "ABC กิ่ง\nทดสอบ 123"}).status_code == 200
    whole = client.post(root + "/evaluate", json={"mode": "whole_document", "global_field_ids": []})
    assert evaluated.status_code == whole.status_code == 200

    def expected(shape):
        # The V3.1 construction: every value built eagerly, nothing encoded ahead of time.
        with client.app.state.database.session_factory() as session:
            record = BenchmarkRepository(session).test_case(case["id"])
            runs = [run_json(r, detail=True) for r in record.runs if not r.archived]
            assert len(runs) == 2 and all(r["fields"][0]["evaluation"]["events"] is not None for r in runs)
            assert all(r["document_evaluation"]["spans"] for r in runs)
            body = shape(record, runs)
            return JSONResponse(json_response.jsonable_encoder(body)).body

    with_runs = lambda record, runs: {**test_case_json(record), "runs": runs}  # noqa: E731
    assert whole.content == expected(with_runs)
    assert client.get(root).content == expected(lambda r, runs: {**with_runs(r, runs), "source_available": True})
    assert client.get(root + "/results").content == expected(lambda r, runs: {"test_case_id": case["id"], "runs": runs})
    job_runs = json.loads(client.get(f"/api/ocr-jobs/{job['job_id']}/results").content)["runs"]
    by_id = {run["id"]: run for run in json.loads(expected(lambda r, runs: {"runs": runs}))["runs"]}
    assert len(job_runs) == 2 and all(run == by_id[run["id"]] for run in job_runs)
