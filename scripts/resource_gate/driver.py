"""Stage 0R deterministic G6 workload driver. Runs in its own container on the isolated
network against the backend under test. Synthetic fixtures only; mock Gateway only.

Modes:
  main     startup, PDF, 80x3 multi-field job with GT prefill, GT evaluation, full-image,
           History/Comparison reads, Excel and Dataset export.
  recover  40x3 job; asks the host orchestrator to SIGKILL/restart the backend after
           committed checkpoints and verifies they survive.
"""
import hashlib
import io
import json
import os
import sys
import time
from itertools import pairwise
from pathlib import Path
from uuid import uuid4

import httpx
import numpy as np
from PIL import Image, ImageDraw

BASE = os.environ["S0R_BASE"]
MOCK = os.environ["S0R_MOCK"]
OUT = Path("/out")
SEED = 20261206
REQUESTS = []
PHASES = []
FAILURES = []
client = httpx.Client(timeout=300, follow_redirects=False, trust_env=False)
phase_name = "init"


def call(method, path, label=None, ok=(200, 201, 202, 204), **kw):
    started = time.time()
    t0 = time.perf_counter()
    try:
        response = client.request(method, BASE + path, **kw)
        status, size = response.status_code, len(response.content)
    except httpx.HTTPError as exc:
        response, status, size = None, type(exc).__name__, 0
    row = {"phase": phase_name, "label": label or f"{method} {path.split('?')[0]}", "status": status,
           "ms": round((time.perf_counter() - t0) * 1000, 2), "bytes": size, "time": started}
    REQUESTS.append(row)
    if status not in ok:
        detail = response.text[:300] if response is not None else ""
        FAILURES.append({**{k: row[k] for k in ("phase", "label", "status")}, "detail": detail})
        return None
    return response


def js(response):
    return response.json() if response is not None else None


class phase:
    def __init__(self, name):
        self.name = name

    def __enter__(self):
        global phase_name
        phase_name = self.name
        self.start = time.time()

    def __exit__(self, kind, exc, tb):
        global phase_name
        PHASES.append({"name": self.name, "start": self.start, "end": time.time(),
                       "error": repr(exc)[:300] if exc else None})
        if exc:
            FAILURES.append({"phase": self.name, "label": "exception", "status": repr(exc)[:300]})
        phase_name = "between"
        return True  # record and continue; identical behaviour for baseline and candidate


def png_bytes(image):
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def fixture_noise():
    """1632x1224 (1,997,568 px) high-entropy RGB PNG, deterministic."""
    rng = np.random.default_rng(SEED)
    return png_bytes(Image.fromarray(rng.integers(0, 256, (1224, 1632, 3), dtype=np.uint8)))


def fixture_cells(count):
    image = Image.new("RGB", (1632, 1224), "white")
    draw = ImageDraw.Draw(image)
    fields = []
    for i in range(count):
        x, y = (i % 8) * 204, (i // 8) * 204
        draw.rectangle((x, y, x + 203, y + 203), fill=(i + 1, 120, 200))
        fields.append({"x1": x, "y1": y, "x2": x + 204, "y2": y + 204})
    return png_bytes(image), fields


def fixture_text():
    image = Image.new("RGB", (1600, 1200), "white")
    draw = ImageDraw.Draw(image)
    for line in range(30):
        draw.text((40, 30 + line * 38), f"SYNTHETIC FULL IMAGE LINE {line:02d} OCRLab 0123456789", fill="black")
    return png_bytes(image)


def fixture_pdf(pages=20):
    """A4 at 140 DPI (1157x1638 px/page) with seeded blocks and text; deterministic content."""
    rng = np.random.default_rng(SEED + 1)
    rendered = []
    for number in range(pages):
        page = Image.new("RGB", (1157, 1638), "white")
        draw = ImageDraw.Draw(page)
        for _ in range(40):
            x, y = int(rng.integers(0, 1000)), int(rng.integers(0, 1500))
            color = tuple(int(v) for v in rng.integers(0, 256, 3))
            draw.rectangle((x, y, x + int(rng.integers(20, 150)), y + int(rng.integers(10, 120))), fill=color)
        for line in range(20):
            draw.text((60, 60 + line * 70), f"SYNTHETIC PDF PAGE {number + 1:02d} LINE {line:02d}", fill="black")
        rendered.append(page)
    out = io.BytesIO()
    rendered[0].save(out, format="PDF", save_all=True, append_images=rendered[1:], resolution=140)
    return out.getvalue()


def wait_ready(seconds=120):
    for _ in range(seconds):
        try:
            if client.get(BASE + "/api/health", timeout=3).status_code == 200:
                return True
        except httpx.HTTPError:
            pass
        time.sleep(1)
    raise RuntimeError("backend not ready")


def setup_catalog():
    models = js(call("GET", "/api/pipelines/models?fresh=true")) or []
    ids = {}
    for kind, version, weight in [("det", "6", "baseline"), ("det", "6", "thai_ft_v2"), ("rec", "5", "baseline"),
                                  ("rec", "5", "thai_ft_v4"), ("rec", "6", "thai_ft_v1")]:
        found = next((m for m in models if m["source"] == "custom" and m["kind"] == kind
                      and m["version"] == version and m["weight"] == weight), None)
        if found is None:
            stem = "text-detection" if kind == "det" else "text-recognition"
            found = js(call("POST", "/api/pipelines/models", json={
                "name": f"SYNTHETIC {kind} {version} {weight}", "kind": kind, "version": version, "weight": weight,
                "source": "custom", "batch_path": f"/api/v1/{stem}-batches?version={version}&model={weight}"}))
        ids[(kind, version, weight)] = found["id"]
    specs = [("det_rec", ("det", "6", "baseline"), ("rec", "5", "baseline"), "v5 baseline"),
             ("det_rec", ("det", "6", "thai_ft_v2"), ("rec", "5", "thai_ft_v4"), "v5 thai_ft_v4"),
             ("rec", None, ("rec", "6", "thai_ft_v1"), "v6 thai_ft_v1")]
    pipelines = []
    for index, (mode, det, rec, suffix) in enumerate(specs):
        config = js(call("POST", "/api/pipelines", json={
            "name": f"S0R {index + 1} {uuid4().hex[:6]}", "source": "custom", "execution_mode": mode, "enabled": True,
            "det_model_id": ids[det] if det else None, "rec_model_id": ids[rec]}))
        pipelines.append((config["pipeline_id"], suffix))
    return pipelines


def run_job(case_id, pipeline_ids, poll=2.0, timeout=1500, on_progress=None):
    job = js(call("POST", f"/api/test-cases/{case_id}/jobs", label="POST /api/test-cases/{id}/jobs",
                  json={"pipelines": pipeline_ids, "idempotency_key": str(uuid4())}))
    started = time.time()
    progress = []
    while time.time() - started < timeout:
        time.sleep(poll)
        try:
            response = client.get(BASE + f"/api/ocr-jobs/{job['job_id']}", timeout=10)
            t = response.elapsed.total_seconds() * 1000
            REQUESTS.append({"phase": phase_name, "label": "GET /api/ocr-jobs/{id} (poll)", "status": response.status_code,
                             "ms": round(t, 2), "bytes": len(response.content), "time": time.time()})
            if response.status_code != 200:
                continue
            job = response.json()
        except httpx.HTTPError as exc:
            REQUESTS.append({"phase": phase_name, "label": "GET /api/ocr-jobs/{id} (poll)", "status": type(exc).__name__,
                             "ms": None, "bytes": 0, "time": time.time()})
            continue
        progress.append({"t": round(time.time() - started, 2), "completed": job["completed_units"],
                         "failed": job["failed_units"], "status": job["status"], "attempts": job["attempt_count"]})
        if on_progress:
            on_progress(job)
        if job["status"] not in ("queued", "running"):
            break
    return job, progress, round(time.time() - started, 2)


def main_workload():
    result = {"mode": "main", "seed": SEED, "fixtures": {}}
    with phase("startup"):
        wait_ready()
        js(call("GET", "/api/health"))
        js(call("GET", "/api/upload-config"))
    with phase("catalog"):
        pipelines = setup_catalog()
        ids = [p for p, _ in pipelines]
        client.post(MOCK + "/diagnostics/profile/sized")
        client.post(MOCK + "/diagnostics/identity/true")
    with phase("pdf"):
        pdf = fixture_pdf()
        result["fixtures"]["pdf"] = {"bytes": len(pdf), "sha256": hashlib.sha256(pdf).hexdigest(), "pages": 20}
        doc = js(call("POST", "/api/documents", label="POST /api/documents (pdf)",
                      files={"file": ("synthetic-20p.pdf", pdf, "application/pdf")}))
        del pdf
        for number in (1, 10, 20):
            call("GET", f"/api/documents/{doc['id']}/pages/{number}/image", label="GET /api/documents/{id}/pages/{n}/image")
        case = js(call("POST", "/api/test-cases", label="POST /api/test-cases (pdf page)", json={
            "document_id": doc["id"], "page_number": 2, "roi": {"x1": 40, "y1": 40, "x2": 1100, "y2": 800},
            "ground_truth_raw": "SYNTHETIC 255 v5 baseline"}))
        result["pdf_case"] = case["id"]
        runs = js(call("POST", f"/api/test-cases/{case['id']}/run", label="POST /api/test-cases/{id}/run (pdf)",
                       json={"pipelines": ids}))
        result["pdf_runs"] = [r["status"] for r in runs["runs"]] if runs else None
        call("GET", f"/api/test-cases/{case['id']}", label="GET /api/test-cases/{id} (pdf)")
    with phase("multifield_job"):
        noise = fixture_noise()
        result["fixtures"]["noise"] = {"bytes": len(noise), "sha256": hashlib.sha256(noise).hexdigest(), "size": [1632, 1224]}
        doc = js(call("POST", "/api/documents", label="POST /api/documents (2MP image)",
                      files={"file": ("synthetic-noise.png", noise, "image/png")}))
        del noise
        case = js(call("POST", "/api/test-cases", label="POST /api/test-cases (global)",
                       json={"document_id": doc["id"], "workflow": "global"}))
        cid = case["id"]
        result["multifield_case"] = cid
        fields = []
        for i in range(80):
            x, y = (i % 10) * 163, (i // 10) * 153
            fields.append({"id": str(uuid4()), "field_index": i + 1, "source": "manual", "ground_truth_raw": None,
                           "roi": {"x1": x, "y1": y, "x2": x + 163, "y2": y + 153}})
        call("PUT", f"/api/test-cases/{cid}/global-fields", label="PUT /api/test-cases/{id}/global-fields",
             json={"fields": fields, "confirmed": True})
        job, progress, elapsed = run_job(cid, ids)
        saved = js(call("GET", f"/api/ocr-jobs/{job['job_id']}/results", label="GET /api/ocr-jobs/{id}/results"))
        result["multifield_job"] = {
            "status": job["status"], "completed_units": job["completed_units"], "failed_units": job["failed_units"],
            "attempt_count": job["attempt_count"], "elapsed_s": elapsed, "polls": len(progress),
            "runs": len(saved["runs"]) if saved else None,
            "field_outputs": sum(len(r["fields"]) for r in saved["runs"]) if saved else None,
            "field_success": sum(f["status"] == "success" for r in saved["runs"] for f in r["fields"]) if saved else None,
            "monotonic": all(a["completed"] <= b["completed"] for a, b in pairwise(progress))}
    with phase("gt_evaluation"):
        detail = js(call("GET", f"/api/test-cases/{cid}", label="GET /api/test-cases/{id} (80 fields)"))
        prefilled = sum(bool((f.get("ground_truth_raw") or "").strip()) for f in detail["global_fields"]) if detail else None
        result["prefilled_fields"] = prefilled
        first = saved["runs"][0]["fields"] if saved else []
        text_by_field = {f["global_field_id"]: f["ocr_text"] for f in first}
        for index, field in enumerate(fields):
            truth = text_by_field.get(field["id"]) or "SYNTHETIC"
            if index % 4 == 0:
                truth = truth + " X"  # deterministic non-zero CER on every fourth field
            call("PUT", f"/api/test-cases/{cid}/global-fields/{field['id']}/ground-truth",
                 label="PUT /api/test-cases/{id}/global-fields/{f}/ground-truth", json={"ground_truth_raw": truth})
        evaluated = js(call("POST", f"/api/test-cases/{cid}/evaluate", label="POST /api/test-cases/{id}/evaluate (per_field)",
                            json={"mode": "per_field", "global_field_ids": [f["id"] for f in fields]}))
        call("PUT", f"/api/test-cases/{cid}/ground-truth", label="PUT /api/test-cases/{id}/ground-truth",
             json={"ground_truth_raw": "\n".join(text_by_field.get(f["id"]) or "SYNTHETIC" for f in fields)})
        whole = js(call("POST", f"/api/test-cases/{cid}/evaluate", label="POST /api/test-cases/{id}/evaluate (whole_document)",
                        json={"mode": "whole_document", "global_field_ids": []}))
        result["evaluation"] = {
            "per_field_cer_first_run": [f["evaluation"]["cer"] for f in evaluated["runs"][0]["fields"][:8]] if evaluated else None,
            "whole_document_cer": [r["document_evaluation"]["cer"] for r in whole["runs"]] if whole else None}
    with phase("full_image"):
        text = fixture_text()
        result["fixtures"]["text"] = {"bytes": len(text), "sha256": hashlib.sha256(text).hexdigest(), "size": [1600, 1200]}
        doc = js(call("POST", "/api/documents", label="POST /api/documents (full image)",
                      files={"file": ("synthetic-full.png", text, "image/png")}))
        del text
        case = js(call("POST", "/api/test-cases", label="POST /api/test-cases (global)",
                       json={"document_id": doc["id"], "workflow": "global"}))
        fid_case = case["id"]
        result["full_image_case"] = fid_case
        full = {"id": str(uuid4()), "field_index": 1, "source": "manual", "ground_truth_raw": None,
                "roi": {"x1": 0, "y1": 0, "x2": 1600, "y2": 1200}}
        call("PUT", f"/api/test-cases/{fid_case}/global-fields", label="PUT /api/test-cases/{id}/global-fields",
             json={"fields": [full], "confirmed": True})
        job, progress, elapsed = run_job(fid_case, ids)
        saved_full = js(call("GET", f"/api/ocr-jobs/{job['job_id']}/results", label="GET /api/ocr-jobs/{id}/results"))
        result["full_image_job"] = {"status": job["status"], "completed_units": job["completed_units"],
                                    "failed_units": job["failed_units"], "elapsed_s": elapsed}
        call("GET", f"/api/test-cases/{fid_case}/alignment-review", label="GET /api/test-cases/{id}/alignment-review")
        truth = (saved_full["runs"][0]["final_text"] if saved_full else "") or "SYNTHETIC"
        call("PUT", f"/api/test-cases/{fid_case}/global-ground-truth", label="PUT /api/test-cases/{id}/global-ground-truth",
             json={"fields": [{"id": full["id"], "ground_truth_raw": truth}], "ground_truth_raw": truth,
                   "evaluation_mode": "whole_document"})
        seed = js(call("GET", f"/api/test-cases/{fid_case}/full-image-alignment", label="GET /api/test-cases/{id}/full-image-alignment"))
        if saved_full and seed:
            # Same flow as the UI: seed references from the stored GT geometry, then confirm each pipeline.
            confirmed = 0
            for saved_run in saved_full["runs"]:
                confirmed += call("PUT", f"/api/test-cases/{fid_case}/full-image-alignment",
                                  label="PUT /api/test-cases/{id}/full-image-alignment",
                                  json={"run_id": saved_run["id"], "confirmed_gt": True, "references": seed["references"]}) is not None
            result["full_image_alignment"] = {"references": len(seed["references"]), "confirmed_runs": confirmed,
                                              "geometry_available": seed["geometry_available"]}
        auto = js(call("POST", f"/api/test-cases/{fid_case}/evaluate", label="POST /api/test-cases/{id}/evaluate (auto)",
                       json={"mode": "auto", "global_field_ids": [full["id"]], "require_complete_gt": True}))
        result["full_image_eval"] = [(r["document_evaluation"] or {}).get("cer") for r in auto["runs"]] if auto else None
        call("GET", f"/api/test-cases/{fid_case}", label="GET /api/test-cases/{id} (full image)")
    with phase("reads"):
        endpoints = ["/api/history?limit=20", "/api/history?limit=20&view=summary", "/api/matrix",
                     "/api/analytics/summary", "/api/analytics/summary?dashboard=true", "/api/analytics/pipelines",
                     "/api/analytics/categories", "/api/analytics/comparison", "/api/analytics/document-types",
                     "/api/analytics/errors", f"/api/test-cases/{cid}", f"/api/test-cases/{cid}/results",
                     f"/api/test-cases/{cid}/error-summary?pipeline_id={ids[0]}&mode=per_field",
                     f"/api/test-cases/{cid}/error-summary?pipeline_id={ids[0]}&mode=whole_document",
                     "/api/dataset/samples?limit=50"]
        for _ in range(3):
            for endpoint in endpoints:
                label = "GET " + endpoint.replace(cid, "{id}").replace(ids[0], "{pipeline}")
                call("GET", endpoint, label=label)
    with phase("exports"):
        current = js(call("GET", f"/api/test-cases/{cid}", label="GET /api/test-cases/{id} (80 fields)"))
        run_ids = []
        for pipeline_id in ids:
            summary = js(call("GET", f"/api/test-cases/{cid}/error-summary?pipeline_id={pipeline_id}",
                              label="GET /api/test-cases/{id}/error-summary"))
            run_ids.append(summary["pipelines"][0]["run_id"])
        for mode, field_ids in (("per_field", [f["id"] for f in fields]), ("whole_document", [])):
            excel = call("POST", f"/api/test-cases/{cid}/evaluation-excel", label=f"POST /api/test-cases/{{id}}/evaluation-excel ({mode})",
                         json={"mode": mode, "pipeline_ids": ids, "run_ids": run_ids, "field_ids": field_ids,
                               "revision": current["updated_at"]})
            if excel is not None:
                result.setdefault("excel", {})[mode] = {"bytes": len(excel.content), "pk": excel.content[:2] == b"PK"}
        report = call("GET", f"/api/test-cases/{cid}/evaluation-report", label="GET /api/test-cases/{id}/evaluation-report")
        result["evaluation_report_bytes"] = len(report.content) if report is not None else None
        dataset = call("POST", "/api/dataset/export", label="POST /api/dataset/export (80 fields)",
                       json={"global_field_ids": [f["id"] for f in fields]})
        result["dataset_export"] = {"bytes": len(dataset.content), "pk": dataset.content[:2] == b"PK"} if dataset is not None else None
        call("GET", "/api/health")
    events = client.get(MOCK + "/diagnostics").json()["events"]
    result["gateway"] = {"calls": len(events), "max_active_on_start": max((e["active_on_start"] for e in events), default=0),
                         "response_bytes": sum(e.get("response_bytes", 0) for e in events),
                         "max_response_bytes": max((e.get("response_bytes", 0) for e in events), default=0),
                         "non_200": sum(e.get("status") != 200 for e in events)}
    return result


def recover_workload():
    result = {"mode": "recover", "seed": SEED}
    with phase("startup"):
        wait_ready()
    with phase("catalog"):
        pipelines = setup_catalog()
        ids = [p for p, _ in pipelines]
        client.post(MOCK + "/diagnostics/profile/sized")
        client.post(MOCK + "/diagnostics/identity/true")
        client.post(MOCK + "/diagnostics/delay/0.4")
    with phase("recovery_job"):
        image, rois = fixture_cells(40)
        doc = js(call("POST", "/api/documents", label="POST /api/documents (cells)",
                      files={"file": ("synthetic-cells.png", image, "image/png")}))
        case = js(call("POST", "/api/test-cases", label="POST /api/test-cases (global)", json={
            "document_id": doc["id"], "workflow": "global", "ground_truth_raw": "synthetic GT disables assistance"}))
        cid = case["id"]
        fields = [{"id": str(uuid4()), "field_index": i + 1, "source": "manual", "roi": roi,
                   "ground_truth_raw": f"SYNTHETIC {i + 1:02d}"} for i, roi in enumerate(rois)]
        call("PUT", f"/api/test-cases/{cid}/global-fields", label="PUT /api/test-cases/{id}/global-fields",
             json={"fields": fields, "confirmed": True})
        state = {"killed": False, "preserved": set()}

        def on_progress(job):
            if not state["killed"] and job["status"] == "running" and job["completed_units"] >= 30:
                saved = client.get(BASE + f"/api/ocr-jobs/{job['job_id']}/results", timeout=30).json()
                state["preserved"] = {f["id"] for r in saved["runs"] for f in r["fields"]}
                state["killed"] = True
                state["kill_at_units"] = job["completed_units"]
                (OUT / "kill_request").write_text(str(time.time()))
                for _ in range(120):
                    if (OUT / "kill_done").exists():
                        break
                    time.sleep(0.5)

        job, progress, elapsed = run_job(cid, ids, poll=1.5, on_progress=on_progress)
        wait_ready()
        saved = js(call("GET", f"/api/ocr-jobs/{job['job_id']}/results", label="GET /api/ocr-jobs/{id}/results"))
        all_ids = [f["id"] for r in saved["runs"] for f in r["fields"]] if saved else []
        expected = {(suffix, i) for _, suffix in pipelines for i in range(40)}
        correct = 0
        if saved:
            suffix_by_pipeline = dict(pipelines)
            cell_by_field = {field["id"]: index + 1 for index, field in enumerate(fields)}
            for run in saved["runs"]:
                suffix = suffix_by_pipeline.get(run["pipeline_id"])
                for f in run["fields"]:
                    cell = cell_by_field.get(f["global_field_id"], 0)
                    correct += f["status"] == "success" and f["ocr_text"] == f"SYNTHETIC {cell:02d} {suffix}"
        result["recovery"] = {
            "status": job["status"], "attempt_count": job["attempt_count"], "completed_units": job["completed_units"],
            "failed_units": job["failed_units"], "elapsed_s": elapsed, "kill_requested": state["killed"],
            "kill_at_units": state.get("kill_at_units"), "preserved_before_kill": len(state["preserved"]),
            "preserved_after": len(state["preserved"].intersection(all_ids)), "persisted": len(all_ids),
            "unique": len(set(all_ids)), "expected": len(expected), "correct_text": correct,
            "monotonic": all(a["completed"] <= b["completed"] for a, b in pairwise(progress)),
            "progress_tail": progress[-3:]}
    events = client.get(MOCK + "/diagnostics").json()["events"]
    result["gateway"] = {"calls": len(events), "max_active_on_start": max((e["active_on_start"] for e in events), default=0)}
    return result


if __name__ == "__main__":
    mode = sys.argv[1]
    outcome = main_workload() if mode == "main" else recover_workload()
    outcome.update(phases=PHASES, failures=FAILURES, requests=REQUESTS)
    (OUT / f"driver-{mode}.json").write_text(json.dumps(outcome, indent=1), encoding="utf-8")
    print(json.dumps({"mode": mode, "failures": len(FAILURES), "phases": [(p["name"], round(p["end"] - p["start"], 1)) for p in PHASES]}))
    sys.exit(0)
