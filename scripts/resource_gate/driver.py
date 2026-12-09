"""Stage 0R deterministic G6 workload driver. Runs in its own container on the isolated
network against the backend under test. Synthetic fixtures only; mock Gateway only.

Modes:
  main         startup, PDF, 80x3 multi-field job with GT prefill, GT evaluation, full-image,
               History/Comparison reads, Excel and Dataset export. The workload the baseline
               supports as well: the only one a baseline comparison is made on.
  v3           the main workload unchanged, then what V3 added: Evaluation Contract v2 preview,
               confirmation and scoring (detector boxes and text-only lines), one unit linked to
               several Ground Truth lines, the contract cohorts of Error Analysis, Calibration,
               Comparison, Summary, Matrix and History, and the Excel export of a v2 evaluation.
  adversarial  the largest inputs the evaluation accepts and the ones it has to refuse
               (review findings BIT-1 and SEC-1), inside the container limits.
  mismatch     a long Ground Truth of which every character is an error: the cost of the
               per-error detail the evaluation stores and returns. Baseline endpoints only.
  recover      40x3 job; asks the host orchestrator to SIGKILL/restart the backend after
               committed checkpoints and verifies they survive.
  scale-FxP    V3.2 profiling points (1x1, 20x1, 40x3, 80x3): one F x P multi-Field job on the
               2 MP image and the reads of its result, nothing else.

The driver decides nothing about memory. It does decide whether the workload did what it was
supposed to do (checks.py): a job that failed, timed out or lost a unit is a failed run, and the
process exits 1.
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

import checks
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
CTX = {}  # ids the later phases of a mode reuse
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


def setup_catalog(count=3):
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
             ("rec", None, ("rec", "6", "thai_ft_v1"), "v6 thai_ft_v1"),
             # V3.4 capacity points only (count > 3); the first three stay the gate's catalog.
             ("det_rec", ("det", "6", "baseline"), ("rec", "6", "thai_ft_v1"), "v6 thai_ft_v1 det"),
             ("rec", None, ("rec", "5", "thai_ft_v4"), "v5 thai_ft_v4 rec")][:count]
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
    if job is None:
        raise RuntimeError("the OCR job was not created")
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
    # Leaving the loop is not success: the caller records the status and whether time ran out.
    job["timed_out"] = job.get("status") in (None, "queued", "running")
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
        CTX["ids"] = ids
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
            "timed_out": job["timed_out"], "runs": len(saved["runs"]) if saved else None,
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
        CTX["text_doc"] = doc["id"]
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
                                    "failed_units": job["failed_units"], "elapsed_s": elapsed, "timed_out": job["timed_out"]}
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
    result["gateway"] = gateway_summary()
    return result


def scale_workload(mode):
    """V3.2 profiling point: one F x P multi-Field job on the main workload's 2 MP image, laid out
    like the main job's first F Fields, and the reads of its result. Nothing before or after it."""
    count, width = checks.SCALES[mode]
    result = {"mode": mode, "seed": SEED, "fixtures": {}, "scale": {"fields": count, "pipelines": width}}
    with phase("startup"):
        wait_ready()
        js(call("GET", "/api/health"))
    with phase("catalog"):
        ids = [p for p, _ in setup_catalog(max(3, width))][:width]
        client.post(MOCK + "/diagnostics/profile/sized")
        client.post(MOCK + "/diagnostics/identity/true")
    with phase("scale_job"):
        noise = fixture_noise()
        result["fixtures"]["noise"] = {"bytes": len(noise), "sha256": hashlib.sha256(noise).hexdigest(), "size": [1632, 1224]}
        doc = js(call("POST", "/api/documents", label="POST /api/documents (2MP image)",
                      files={"file": ("synthetic-noise.png", noise, "image/png")}))
        del noise
        case = js(call("POST", "/api/test-cases", label="POST /api/test-cases (global)",
                       json={"document_id": doc["id"], "workflow": "global"}))
        cid = case["id"]
        # Up to 80 Fields: the main job's 10 x 8 grid of 163 x 153 cells. More Fields: a finer
        # grid over the same 1632 x 1224 image (240 -> 20 x 12 cells of 81 x 102).
        cols = 10 if count <= 80 else 20 if count <= 240 else 30
        w, h = (163, 153) if count <= 80 else (1632 // cols, 1224 // -(-count // cols))
        fields = [{"id": str(uuid4()), "field_index": i + 1, "source": "manual", "ground_truth_raw": None,
                   "roi": {"x1": (i % cols) * w, "y1": (i // cols) * h, "x2": (i % cols) * w + w, "y2": (i // cols) * h + h}}
                  for i in range(count)]
        call("PUT", f"/api/test-cases/{cid}/global-fields", label="PUT /api/test-cases/{id}/global-fields",
             json={"fields": fields, "confirmed": True})
        job, progress, elapsed = run_job(cid, ids, timeout=max(1500, 2 * count * width))
        saved = js(call("GET", f"/api/ocr-jobs/{job['job_id']}/results", label="GET /api/ocr-jobs/{id}/results"))
        outputs = [f for r in saved["runs"] for f in r["fields"]] if saved else []
        result["scale_job"] = {
            "status": job["status"], "completed_units": job["completed_units"], "failed_units": job["failed_units"],
            "attempt_count": job["attempt_count"], "elapsed_s": elapsed, "polls": len(progress), "timed_out": job["timed_out"],
            "runs": len(saved["runs"]) if saved else None, "field_outputs": len(outputs) if saved else None,
            "field_success": sum(f["status"] == "success" for f in outputs) if saved else None,
            # one result per (run, Field): a duplicate would count as an output but not here
            "unique_outputs": len({(r["id"], f["global_field_id"]) for r in saved["runs"] for f in r["fields"]}) if saved else None,
            "monotonic": all(a["completed"] <= b["completed"] for a, b in pairwise(progress))}
    with phase("scale_reads"):
        detail = js(call("GET", f"/api/test-cases/{cid}", label="GET /api/test-cases/{id}"))
        result["detail_fields"] = len(detail["global_fields"]) if detail else None
        call("GET", f"/api/test-cases/{cid}/results", label="GET /api/test-cases/{id}/results")
        call("GET", "/api/history?limit=20&view=summary")
    result["gateway"] = gateway_summary()
    return result


def gateway_summary():
    events = client.get(MOCK + "/diagnostics").json()["events"]
    return {"calls": len(events), "max_active_on_start": max((e["active_on_start"] for e in events), default=0),
            "response_bytes": sum(e.get("response_bytes", 0) for e in events),
            "max_response_bytes": max((e.get("response_bytes", 0) for e in events), default=0),
            "non_200": sum(e.get("status") != 200 for e in events)}


FULL_PAGE = {"x1": 0, "y1": 0, "x2": 1600, "y2": 1200}  # fixture_text()


def full_page_case(ground_truth):
    """A global test case on the synthetic text page with one Field over the whole page.
    ``None`` lets an OCR job draft the Ground Truth (and its geometry); a text disables that."""
    case = js(call("POST", "/api/test-cases", label="POST /api/test-cases (global)",
                   json={"document_id": CTX["text_doc"], "workflow": "global"}))
    field = {"id": str(uuid4()), "field_index": 1, "source": "manual", "ground_truth_raw": ground_truth, "roi": FULL_PAGE}
    call("PUT", f"/api/test-cases/{case['id']}/global-fields", label="PUT /api/test-cases/{id}/global-fields",
         json={"fields": [field], "confirmed": True})
    return case["id"], field


def run_now(case_id, pipeline_ids):
    runs = js(call("POST", f"/api/test-cases/{case_id}/run", label="POST /api/test-cases/{id}/run (full page)",
                   json={"pipelines": pipeline_ids}))
    return runs["runs"] if runs else []


def set_ground_truth(case_id, field, text, ok=(200,)):
    call("PUT", f"/api/test-cases/{case_id}/global-ground-truth", label="PUT /api/test-cases/{id}/global-ground-truth", ok=ok,
         json={"fields": [{"id": field["id"], "ground_truth_raw": text}], "ground_truth_raw": text, "evaluation_mode": "whole_document"})
    return REQUESTS[-1]["status"]


def references_of(case_id):
    seed = js(call("GET", f"/api/test-cases/{case_id}/full-image-alignment", label="GET /api/test-cases/{id}/full-image-alignment"))
    return seed["references"] if seed else []


def v2_request(run_id, references, links=None):
    return {"run_id": run_id, "references": references, "confirmed_gt": True, "contract_version": 2,
            "links": links, "extra_box_ids": []}


def preview_v2(case_id, run_id, references, ok=(200,)):
    response = call("POST", f"/api/test-cases/{case_id}/spatial-comparison", label="POST /api/test-cases/{id}/spatial-comparison (v2)",
                    ok=ok, json=v2_request(run_id, references))
    return js(response) if REQUESTS[-1]["status"] == 200 else None


def confirm_v2(case_id, run_id, references, preview, links=None, ok=(200,)):
    """What a person does on the alignment page: keep the links geometry is certain of, accept the
    proposals, pair what is left in reading order, confirm. ``links`` replaces all of that."""
    if links is None and preview is not None and not preview["complete"]:
        links = [{"box_ids": item["box_ids"], "reference_ids": item["reference_ids"]} for item in preview["links"] + preview["proposals"]]
        boxes = {b for link in links for b in link["box_ids"]}
        linked = {r for link in links for r in link["reference_ids"]}
        links += [{"box_ids": [box["id"]], "reference_ids": [reference["id"]]} for box, reference in zip(
            [b for b in preview["boxes"] if b["id"] not in boxes], [r for r in references if r["id"] not in linked], strict=False)]
    response = call("PUT", f"/api/test-cases/{case_id}/full-image-alignment", label="PUT /api/test-cases/{id}/full-image-alignment (v2)",
                    ok=ok, json=v2_request(run_id, references, links))
    return (js(response)["full_image_alignment"] or {}).get(run_id) if REQUESTS[-1]["status"] == 200 else None


def document_scores(case_id):
    evaluated = js(call("POST", f"/api/test-cases/{case_id}/evaluate", label="POST /api/test-cases/{id}/evaluate (whole_document)",
                        json={"mode": "whole_document"}))
    keys = ("contract_version", "contract_revision", "cer", "character_edits", "gt_characters")
    return {run["id"]: {k: (run["document_evaluation"] or {}).get(k) for k in keys} for run in evaluated["runs"]} if evaluated else {}


def v3_workload():
    """Candidate-only: everything here uses endpoints or parameters the baseline does not have."""
    result = main_workload()  # the original phases, unchanged and first
    result["mode"] = "v3"
    ids = CTX["ids"]
    v3 = result["v3"] = {}
    with phase("v3_alignment"):
        # Two detector pipelines and one recognition-only pipeline on the full page: the first two
        # are put into correspondence by their detector boxes, the third by its stored OCR lines.
        cid, field = full_page_case(None)
        v3["alignment_case"] = cid
        job, _, elapsed = run_job(cid, ids)
        v3["job"] = {"status": job["status"], "completed_units": job["completed_units"], "failed_units": job["failed_units"],
                     "elapsed_s": elapsed, "timed_out": job["timed_out"]}
        saved = js(call("GET", f"/api/ocr-jobs/{job['job_id']}/results", label="GET /api/ocr-jobs/{id}/results"))
        runs = saved["runs"] if saved else []
        set_ground_truth(cid, field, (runs[0]["final_text"] if runs else "") or "SYNTHETIC")
        references = references_of(cid)
        previews, confirmed, units = 0, 0, []
        for run in runs:
            preview = preview_v2(cid, run["id"], references)
            previews += preview is not None
            stored = confirm_v2(cid, run["id"], references, preview)
            confirmed += stored is not None
            units.append((stored or {}).get("prediction_units"))
        scores = document_scores(cid)
        v3["alignment_v2"] = {"references": len(references), "previews": previews, "confirmed": confirmed,
                              "prediction_units": units, "scores": [scores.get(run["id"], {}) for run in runs]}
        call("GET", f"/api/test-cases/{cid}/alignment-review", label="GET /api/test-cases/{id}/alignment-review")
        v3_case = cid
    with phase("v3_split_merge"):
        # One detected unit that holds three Ground Truth lines. The lines are the words of the
        # unit's own text with the last character changed, so exactly one edit is expected.
        cid, field = full_page_case("")
        run = run_now(cid, ids[:1])[0]
        words = run["final_text"].split()
        truth = "\n".join([words[0], " ".join(words[1:-1]), words[-1][:-1] + "#"])
        set_ground_truth(cid, field, truth)
        references = references_of(cid)
        preview = preview_v2(cid, run["id"], references)
        link = [{"box_ids": [b["id"] for b in preview["boxes"]], "reference_ids": [r["id"] for r in references]}]
        stored = confirm_v2(cid, run["id"], references, preview, links=link)
        score = document_scores(cid).get(run["id"], {})
        v3["split_merge"] = {"references": len(references), "units": len(preview["boxes"]), "saved": stored is not None,
                             "kinds": [unit["kind"] for unit in (stored or {}).get("units", [])],
                             "character_edits": score.get("character_edits"), "cer": score.get("cer")}
    with phase("v3_analytics"):
        endpoints = {
            "errors_v1": "/api/analytics/errors?contract_version=1", "errors_v2": "/api/analytics/errors?contract_version=2",
            "calibration_v1": "/api/analytics/calibration?contract_version=1", "calibration_v2": "/api/analytics/calibration?contract_version=2",
            "comparison_v2": "/api/analytics/comparison?contract_version=2", "summary_v2": "/api/analytics/summary?contract_version=2",
            "dashboard_v2": "/api/analytics/summary?dashboard=true&contract_version=2", "matrix_v2": "/api/matrix?contract_version=2",
            "document_types_v2": "/api/analytics/document-types?contract_version=2",
            "history": "/api/history?limit=20&view=summary", "history_full": "/api/history?limit=20",
            "error_summary_v2": f"/api/test-cases/{v3_case}/error-summary?pipeline_id={ids[0]}&mode=whole_document",
            "alignment_review": f"/api/test-cases/{v3_case}/alignment-review"}
        analytics = v3["analytics"] = {}
        for _ in range(3):
            for name, endpoint in endpoints.items():
                body = js(call("GET", endpoint, label="GET " + endpoint.replace(v3_case, "{id}").replace(ids[0], "{pipeline}")))
                keep = ("contract_version", "total", "evaluated_results", "other_contract_results", "superseded_results")
                analytics[name] = {"status": REQUESTS[-1]["status"],
                                   **({k: body[k] for k in keep if k in body} if isinstance(body, dict) else {})}
    with phase("v3_exports"):
        current = js(call("GET", f"/api/test-cases/{v3_case}", label="GET /api/test-cases/{id} (v2 case)"))
        run_ids = []
        for pipeline_id in ids:
            summary = js(call("GET", f"/api/test-cases/{v3_case}/error-summary?pipeline_id={pipeline_id}&mode=whole_document",
                              label="GET /api/test-cases/{id}/error-summary (v2)"))
            run_ids.append(summary["pipelines"][0]["run_id"])
        excel = call("POST", f"/api/test-cases/{v3_case}/evaluation-excel", label="POST /api/test-cases/{id}/evaluation-excel (v2)",
                     json={"mode": "whole_document", "pipeline_ids": ids, "run_ids": run_ids, "revision": current["updated_at"]})
        v3["excel_v2"] = {"bytes": len(excel.content), "pk": excel.content[:2] == b"PK"} if excel is not None else None
        call("GET", "/api/health")
    result["gateway"] = gateway_summary()
    return result


def distinct_text(count):
    """``count`` different code points that are valid in UTF-8 and unchanged by normalization:
    CJK Extension B (U+20000..), then the basic CJK block."""
    blocks = [chr(0x20000 + i) for i in range(min(count, 42_720))] + [chr(0x4E00 + i) for i in range(max(0, count - 42_720))]
    return "".join(blocks)


def adversarial_start(result):
    with phase("startup"):
        wait_ready()
    with phase("catalog"):
        ids = [p for p, _ in setup_catalog()]
        client.post(MOCK + "/diagnostics/profile/sized")
        client.post(MOCK + "/diagnostics/identity/true")
        text = fixture_text()
        result["fixtures"]["text"] = {"bytes": len(text), "sha256": hashlib.sha256(text).hexdigest(), "size": [1600, 1200]}
        CTX["text_doc"] = js(call("POST", "/api/documents", label="POST /api/documents (full image)",
                                  files={"file": ("synthetic-full.png", text, "image/png")}))["id"]
    return ids


def mismatch_workload():
    """A Ground Truth of 50,000 different code points against a short OCR text that shares none of
    them: exactly 50,000 edits per pipeline (every Ground Truth character is substituted or
    deleted), each stored and returned as its own error event. Only endpoints the baseline has."""
    result = {"mode": "mismatch", "seed": SEED, "fixtures": {}}
    ids = adversarial_start(result)
    with phase("mismatch_distinct_gt"):
        cid, field = full_page_case("")
        runs = run_now(cid, ids)
        status = set_ground_truth(cid, field, distinct_text(50_000))
        scores = document_scores(cid) if status == 200 else {}
        result["mismatch"] = {
            "characters": 50_000, "ground_truth_status": status, "status": REQUESTS[-1]["status"], "ms": REQUESTS[-1]["ms"],
            "response_bytes": REQUESTS[-1]["bytes"],
            "character_edits": [scores.get(run["id"], {}).get("character_edits") for run in runs],
            "gt_characters": [scores.get(run["id"], {}).get("gt_characters") for run in runs]}
    with phase("after"):
        result["mismatch"]["healthy_after"] = call("GET", "/api/health") is not None
        call("GET", "/api/history?limit=20&view=summary")
    result["gateway"] = gateway_summary()
    return result


def adversarial_workload():
    """BIT-1 and SEC-1 under the container limits. Every expected number is known by construction:

    * a 30,000 character OCR text without a repeated code point against the same text with every
      1,000th character replaced by one that occurs nowhere else costs exactly 30 edits (a long
      document in a large alphabet, read almost correctly);
    * 128 OCR lines of 255 digits against the same lines with the last character replaced cost
      exactly 128 edits over 32,640 Ground Truth characters. 128 units / 32,768 characters is the
      documented limit; one line more, or 16,000 one-character lines, has to be refused with 422.
    """
    result = {"mode": "adversarial", "seed": SEED, "fixtures": {}}
    adversarial = result["adversarial"] = {}
    ids = adversarial_start(result)
    with phase("adversarial_high_cardinality"):
        client.post(MOCK + "/diagnostics/distinct/30000")
        cid, field = full_page_case("")
        runs = run_now(cid, ids)
        client.post(MOCK + "/diagnostics/distinct/0")
        read = (runs[0]["final_text"] if runs else "") or ""
        truth = "".join("#" if index % 1000 == 500 else unit for index, unit in enumerate(read))
        status = set_ground_truth(cid, field, truth)
        scores = document_scores(cid) if status == 200 else {}
        adversarial["high_cardinality"] = {
            "ocr_characters": len(read), "distinct": len(set(read)), "ground_truth_status": status,
            "status": REQUESTS[-1]["status"], "ms": REQUESTS[-1]["ms"], "response_bytes": REQUESTS[-1]["bytes"],
            "character_edits": [scores.get(run["id"], {}).get("character_edits") for run in runs],
            "gt_characters": [scores.get(run["id"], {}).get("gt_characters") for run in runs]}
        adversarial["oversized_ground_truth"] = {"characters": 100_001, "status": set_ground_truth(cid, field, "ก" * 100_001, ok=(422,))}
    with phase("adversarial_text_only"):
        # Recognition-only pipeline: no detector boxes, so the units are the stored OCR lines.
        client.post(MOCK + "/diagnostics/lines/128/255")
        cid, field = full_page_case("")
        run = run_now(cid, ids[2:])[0]
        lines = (run["final_text"] or "").split("\n")
        set_ground_truth(cid, field, "\n".join(line[:-1] + "#" for line in lines))
        references = references_of(cid)
        preview = preview_v2(cid, run["id"], references)
        stored = confirm_v2(cid, run["id"], references, preview)
        score = document_scores(cid).get(run["id"], {}) if stored else {}
        adversarial["text_only_maximum"] = {
            "ocr_lines": len(lines), "ocr_characters": sum(len(line) for line in lines), "references": len(references),
            "prediction_units": (preview or {}).get("prediction_units"), "units": len((preview or {}).get("boxes", [])),
            "saved": stored is not None, "character_edits": score.get("character_edits"), "gt_characters": score.get("gt_characters")}
        refused = adversarial["text_only_refused"] = {}
        for count, width in ((129, 6), (16_000, 1)):
            client.post(MOCK + f"/diagnostics/lines/{count}/{width}")
            cid, field = full_page_case("")
            run = run_now(cid, ids[2:])[0]
            got = len((run["final_text"] or "").split("\n"))
            set_ground_truth(cid, field, "SYNTHETIC\nGROUND TRUTH")
            references = references_of(cid)
            preview_v2(cid, run["id"], references, ok=(422,))
            first = REQUESTS[-1]
            confirm_v2(cid, run["id"], references, None, ok=(422,))
            refused[str(count)] = {"ocr_lines": got, "preview_status": first["status"], "preview_ms": first["ms"],
                                   "save_status": REQUESTS[-1]["status"], "save_ms": REQUESTS[-1]["ms"]}
        client.post(MOCK + "/diagnostics/lines/1/6")
    with phase("after"):
        adversarial["healthy_after"] = call("GET", "/api/health") is not None
        call("GET", "/api/history?limit=20&view=summary")
    result["gateway"] = gateway_summary()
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
            "failed_units": job["failed_units"], "elapsed_s": elapsed, "timed_out": job["timed_out"], "kill_requested": state["killed"],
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
    outcome = {"main": main_workload, "v3": v3_workload, "adversarial": adversarial_workload, "mismatch": mismatch_workload,
               "recover": recover_workload, **{name: lambda: scale_workload(mode) for name in checks.SCALES}}[mode]()
    # A request that failed is already in FAILURES. So is, from here on, a workload that answered
    # every request and still did not do its job (ARC-3): failed or unfinished job, lost unit, ...
    FAILURES.extend({"phase": "outcome", "label": "outcome", "status": reason} for reason in checks.workload_failures(mode, outcome))
    outcome.update(phases=PHASES, failures=FAILURES, requests=REQUESTS)
    (OUT / f"driver-{mode}.json").write_text(json.dumps(outcome, indent=1), encoding="utf-8")
    print(json.dumps({"mode": mode, "failures": len(FAILURES), "outcome": [f["status"] for f in FAILURES if f["phase"] == "outcome"],
                      "phases": [(p["name"], round(p["end"] - p["start"], 1)) for p in PHASES]}))
    sys.exit(1 if FAILURES else 0)
