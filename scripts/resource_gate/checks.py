"""Pass/fail rules of the resource gate, as pure functions (stdlib only).

The driver (inside the isolated network) and the orchestrator (on the host) both import this
file, and backend/tests/test_v31_resource_gate_checks.py feeds it broken results to prove that
each rule rejects what it is there to reject. Nothing here measures anything: the numbers come
from the kernel's accounting and from the application's own answers.

Owner decision D-9, never adjusted to make a run pass: 512,000,000 B hard limit, 1 vCPU, no swap;
memory.peak at most 409,600,000 B (file cache included, exactly as the kernel reports it);
event-loop lag at most one second; baseline-to-candidate delta of the median peak at most
4,096,000 B.
"""
import statistics

LIMIT, TARGET, LAG_LIMIT, DELTA_LIMIT = 512_000_000, 409_600_000, 1.0, 4_096_000
# V3.2 profiling points: one multi-Field job of F Fields x P Pipelines on the 2 MP image and the
# reads of its result, nothing else. "main" stays the 80 x 3 gate workload; scale-80x3 is the
# same job without the phases around it, so the four points are comparable with each other.
SCALES = {"scale-1x1": (1, 1), "scale-20x1": (20, 1), "scale-40x3": (40, 3), "scale-80x3": (80, 3)}
# V3.4 capacity points (owner target 240 Fields x 5 Pipelines). 300x5 and 480x5 exceed the
# application limit: exploratory only, against an image built with raised constants.
SCALES_V34 = {"scale-20x5": (20, 5), "scale-80x5": (80, 5), "scale-120x5": (120, 5), "scale-240x5": (240, 5),
              "scale-300x5": (300, 5), "scale-480x5": (480, 5)}
SCALES = {**SCALES, **SCALES_V34}
MODES = ("main", "v3", "recover", "adversarial", "mismatch", *SCALES)
# What a run of each mode can be used for. "main" is the workload both the baseline and the
# candidate support, so only it carries a baseline comparison. The others exercise code the
# baseline does not have (or a defect it does not have): absolute gates only.
COMPARISON = {"main": "baseline-supported", "recover": "baseline-supported", "mismatch": "baseline-supported",
              "v3": "candidate-only", "adversarial": "candidate-only", **dict.fromkeys(SCALES, "baseline-supported"), **dict.fromkeys(SCALES_V34, "candidate-only")}
STATES = ("gate-equivalent", "cold", "natural")


def job_failures(name, job, *, units, timed_out=False):
    """Why a finished OCR job is not the outcome the workload needs."""
    if not isinstance(job, dict):
        return [f"{name}: the job was not created or its result is missing"]
    reasons = []
    if timed_out:
        reasons.append(f"{name}: the job did not finish inside the poll window (last status {job.get('status')!r})")
    if job.get("status") != "completed":
        reasons.append(f"{name}: job status is {job.get('status')!r}, expected 'completed'")
    if job.get("completed_units") != units:
        reasons.append(f"{name}: {job.get('completed_units')!r} units completed, expected {units}")
    if job.get("failed_units") != 0:
        reasons.append(f"{name}: {job.get('failed_units')!r} units failed, expected 0")
    if job.get("monotonic") is False:
        reasons.append(f"{name}: reported progress went backwards")
    return reasons


def _numbers(values, count):
    return isinstance(values, list) and len(values) == count and all(isinstance(v, (int, float)) for v in values)


def main_failures(result):
    """The original G6 workload: every step has to have produced its result."""
    reasons = []
    if result.get("pdf_runs") != ["success"] * 3:
        reasons.append(f"pdf: run statuses are {result.get('pdf_runs')!r}, expected three successes")
    job = result.get("multifield_job")
    reasons += job_failures("multifield_job", job, units=240, timed_out=bool((job or {}).get("timed_out")))
    if isinstance(job, dict) and (job.get("runs"), job.get("field_outputs"), job.get("field_success")) != (3, 240, 240):
        reasons.append("multifield_job: stored results are "
                       f"{job.get('runs')!r} runs / {job.get('field_outputs')!r} outputs / {job.get('field_success')!r} successes, expected 3 / 240 / 240")
    evaluation = result.get("evaluation") or {}
    if not _numbers(evaluation.get("per_field_cer_first_run"), 8) or not _numbers(evaluation.get("whole_document_cer"), 3):
        reasons.append("gt_evaluation: per-Field or whole-document scores are missing")
    full = result.get("full_image_job")
    reasons += job_failures("full_image_job", full, units=3, timed_out=bool((full or {}).get("timed_out")))
    if (result.get("full_image_alignment") or {}).get("confirmed_runs") != 3:
        reasons.append("full_image: the correspondence was not confirmed for all three runs")
    if not _numbers(result.get("full_image_eval"), 3):
        reasons.append("full_image: scores after the confirmed correspondence are missing")
    excel = result.get("excel") or {}
    if not all((excel.get(mode) or {}).get("pk") is True for mode in ("per_field", "whole_document")):
        reasons.append("exports: an Excel export is missing or is not a workbook")
    if not result.get("evaluation_report_bytes"):
        reasons.append("exports: the evaluation report is missing")
    if (result.get("dataset_export") or {}).get("pk") is not True:
        reasons.append("exports: the dataset export is missing or is not an archive")
    if (result.get("gateway") or {}).get("non_200") != 0:
        reasons.append("gateway: the synthetic gateway answered a request with an error")
    return reasons


def v3_failures(result):
    """The V3 additions on top of the original workload (candidate-only)."""
    reasons = main_failures(result)
    v3 = result.get("v3") or {}
    reasons += job_failures("v3 job", v3.get("job"), units=3, timed_out=bool((v3.get("job") or {}).get("timed_out")))
    v2 = v3.get("alignment_v2") or {}
    if v2.get("previews") != 3 or v2.get("confirmed") != 3:
        reasons.append(f"v3 alignment: {v2.get('previews')!r} previews / {v2.get('confirmed')!r} confirmations, expected 3 / 3")
    if sorted(v2.get("prediction_units") or []) != ["detector_boxes", "detector_boxes", "ocr_lines"]:
        reasons.append(f"v3 alignment: prediction units are {v2.get('prediction_units')!r}, expected two detector runs and one text-only run")
    scores = v2.get("scores") or []
    if len(scores) != 3 or any(s.get("contract_version") != 2 or s.get("contract_revision") != 2
                               or not isinstance(s.get("cer"), (int, float)) for s in scores):
        reasons.append("v3 alignment: a run has no Evaluation Contract v2 (revision 2) score")
    grouped = v3.get("split_merge") or {}
    # One unit holding three Ground Truth lines, built to differ in exactly one character.
    if (grouped.get("saved"), grouped.get("units"), grouped.get("references"), grouped.get("kinds"), grouped.get("character_edits")) != (True, 1, 3, ["merge"], 1):
        reasons.append(f"v3 split/merge: one unit linked to three Ground Truth lines was not confirmed and scored with one edit ({grouped!r})")
    analytics = v3.get("analytics") or {}
    for name in ("errors_v1", "errors_v2", "calibration_v1", "calibration_v2", "comparison_v2", "summary_v2", "matrix_v2"):
        if (analytics.get(name) or {}).get("status") != 200:
            reasons.append(f"v3 analytics: {name} did not answer 200")
    if (analytics.get("errors_v2") or {}).get("contract_version") != 2 or not (analytics.get("errors_v2") or {}).get("total"):
        reasons.append("v3 analytics: the v2 Error Analysis cohort has no events")
    if (analytics.get("summary_v2") or {}).get("evaluated_results", 0) < 3:
        reasons.append("v3 analytics: the v2 cohort does not hold the three v2 results")
    if (v3.get("excel_v2") or {}).get("pk") is not True:
        reasons.append("v3 export: the Excel export of the v2 evaluation is missing")
    return reasons


def adversarial_failures(result):
    """BIT-1 / SEC-1 inside the container: the largest accepted inputs are answered, the oversized
    ones are refused, and the service is still healthy afterwards."""
    reasons = []
    adversarial = result.get("adversarial") or {}
    wide = adversarial.get("high_cardinality") or {}
    if (wide.get("ocr_characters"), wide.get("distinct")) != (30_000, 30_000):
        reasons.append(f"adversarial: the OCR text was not 30,000 different code points ({wide.get('ocr_characters')!r} / {wide.get('distinct')!r})")
    # Known by construction: every 1,000th character replaced by one that occurs nowhere else.
    elif wide.get("status") != 200 or wide.get("character_edits") != [30] * 3 or wide.get("gt_characters") != [30_000] * 3:
        reasons.append(f"adversarial: the long high-cardinality document was answered {wide.get('status')!r} and scored "
                       f"{wide.get('character_edits')!r} / {wide.get('gt_characters')!r}, expected 200 and 30 / 30,000 for each of the three pipelines")
    oversized = adversarial.get("oversized_ground_truth") or {}
    if oversized.get("status") != 422:
        reasons.append(f"adversarial: a 100,001 character Ground Truth was answered {oversized.get('status')!r}, expected 422")
    largest = adversarial.get("text_only_maximum") or {}
    if (largest.get("ocr_lines"), largest.get("ocr_characters"), largest.get("prediction_units"), largest.get("units")) != (128, 32_640, "ocr_lines", 128):
        reasons.append(f"adversarial: the largest accepted text-only comparison was not 128 stored OCR lines of 255 characters ({largest!r})")
    elif (largest.get("saved"), largest.get("character_edits"), largest.get("gt_characters")) != (True, 128, 32_640):
        reasons.append(f"adversarial: 128 lines with one changed character each were scored {largest.get('character_edits')!r} / "
                       f"{largest.get('gt_characters')!r}, expected 128 / 32,640")
    refused = adversarial.get("text_only_refused") or {}
    for count in (129, 16_000):
        row = refused.get(str(count)) or {}
        if row.get("ocr_lines") != count or (row.get("preview_status"), row.get("save_status")) != (422, 422):
            reasons.append(f"adversarial: a text-only comparison of {count:,} OCR lines was answered "
                           f"{row.get('preview_status')!r} / {row.get('save_status')!r} (preview / save), expected 422 / 422")
    if adversarial.get("healthy_after") is not True:
        reasons.append("adversarial: the service did not answer the health check afterwards")
    return reasons


def recovery_failures(recovery):
    """Interrupted-job recovery: the kill really happened and nothing was lost, repeated or wrong."""
    if not isinstance(recovery, dict):
        return ["recovery: no result"]
    reasons = job_failures("recovery_job", recovery, units=120, timed_out=bool(recovery.get("timed_out")))
    if recovery.get("kill_requested") is not True:
        reasons.append("recovery: the backend was never killed (the job finished before 30 committed units were seen)")
    if not isinstance(recovery.get("attempt_count"), int) or recovery["attempt_count"] < 2:
        reasons.append(f"recovery: attempt count is {recovery.get('attempt_count')!r}; a recovered job has at least 2")
    before, after = recovery.get("preserved_before_kill"), recovery.get("preserved_after")
    if not isinstance(before, int) or before < 30:
        reasons.append(f"recovery: {before!r} outputs were committed before the kill, expected at least 30")
    if after != before:
        reasons.append(f"recovery: {after!r} of the {before!r} outputs committed before the kill are still there")
    expected = recovery.get("expected")
    if expected != 120 or recovery.get("persisted") != expected:
        reasons.append(f"recovery: {recovery.get('persisted')!r} outputs stored, expected {expected!r} (120)")
    if recovery.get("unique") != recovery.get("persisted"):
        reasons.append(f"recovery: {recovery.get('persisted')!r} outputs but {recovery.get('unique')!r} distinct ones (a unit was stored twice)")
    if recovery.get("correct_text") != expected:
        reasons.append(f"recovery: {recovery.get('correct_text')!r} outputs carry the right text for their cell and pipeline, expected {expected!r}")
    return reasons


def mismatch_failures(result):
    """Every Ground Truth character an error: answered, and with the count known by construction."""
    row = result.get("mismatch") or {}
    reasons = []
    if row.get("status") != 200 or row.get("character_edits") != [50_000] * 3 or row.get("gt_characters") != [50_000] * 3:
        reasons.append(f"mismatch: a 50,000 distinct code point Ground Truth was answered {row.get('status')!r} and scored "
                       f"{row.get('character_edits')!r} / {row.get('gt_characters')!r}, expected 200 and 50,000 / 50,000 for each of the three pipelines")
    if row.get("healthy_after") is not True:
        reasons.append("mismatch: the service did not answer the health check afterwards")
    return reasons


def scale_failures(mode, result):
    """A profiling point counts only if the whole F x P job was done and stored."""
    fields, pipelines = SCALES[mode]
    units = fields * pipelines
    job = result.get("scale_job")
    reasons = job_failures(mode, job, units=units, timed_out=bool((job or {}).get("timed_out")))
    stored = tuple((job or {}).get(key) for key in ("runs", "field_outputs", "field_success", "unique_outputs"))
    if isinstance(job, dict) and stored != (pipelines, units, units, units):
        reasons.append(f"{mode}: stored results are {stored[0]!r} runs / {stored[1]!r} outputs / {stored[2]!r} successes / "
                       f"{stored[3]!r} unique, expected {pipelines} / {units} / {units} / {units}")
    if result.get("detail_fields") != fields:
        reasons.append(f"{mode}: the Test Case detail lists {result.get('detail_fields')!r} Fields, expected {fields}")
    return reasons


def workload_failures(mode, result):
    if mode in SCALES:
        return scale_failures(mode, result)
    if mode == "recover":
        return recovery_failures(result.get("recovery"))
    if mode == "mismatch":
        return mismatch_failures(result)
    if mode == "adversarial":
        return adversarial_failures(result)
    return v3_failures(result) if mode == "v3" else main_failures(result)


def gate_facts(after, end_state, max_lag, driver):
    """The measured facts the verdict is drawn from: the kernel's counters after the workload, the
    container's end state, the largest event-loop lag of all samples (None without samples) and the
    driver's result (empty when it left none)."""
    events = (after or {}).get("memory.events") or {}
    peak = (after or {}).get("memory.peak")
    return {"memory.peak": peak, "headroom_pct_of_limit": round((LIMIT - peak) / LIMIT * 100, 4) if peak else None,
            "peak_le_target": isinstance(peak, int) and 0 < peak <= TARGET,
            "oom": events.get("oom"), "oom_kill": events.get("oom_kill"),
            "events_max": events.get("max"), "events_high": events.get("high"),
            "oom_killed_flag": (end_state or {}).get("oom_killed"),
            "max_lag_s": max_lag, "lag_le_limit": isinstance(max_lag, (int, float)) and max_lag <= LAG_LIMIT,
            "driver_failures": len(driver.get("failures", [])) if driver else None}


def gate_failures(summary, driver, *, mode, require_state=None):
    """Every reason this single run is not a pass. Missing evidence is a failure, never a pass."""
    gate = summary.get("gate") or {}
    configured = summary.get("startup") or {}
    reasons = [reason for reason, broken in (
        ("orchestrator error", bool(summary.get("orchestrator_error"))),
        ("the container did not run under the gate limits (512,000,000 B, no swap, 1 vCPU)",
         (configured.get("memory.max"), configured.get("memory.swap.max"), configured.get("cpu.max")) != (str(LIMIT), "0", "100000 100000")),
        ("driver did not finish cleanly", summary.get("driver_exit") != 0 or bool(summary.get("driver_timeout"))),
        ("memory.peak missing or above target", not gate.get("peak_le_target")),
        ("OOM event recorded", gate.get("oom") != "0" or gate.get("oom_kill") != "0" or gate.get("oom_killed_flag") != "false"),
        ("memory.max was hit", gate.get("events_max") != "0"),
        ("event-loop lag missing or above limit", not gate.get("lag_le_limit")),
        ("workload reported failures or no result", gate.get("driver_failures") != 0),
        ("credential appeared in logs", bool(summary.get("password_seen_in_logs"))),
    ) if broken]
    if not driver:
        reasons.append("no driver result")
    else:
        # Checked again on the host from the driver's raw numbers: a driver that forgot to
        # complain cannot pass the gate.
        reasons += [f"outcome: {reason}" for reason in workload_failures(mode, driver)]
    if mode == "recover":
        if not summary.get("killed_state"):
            reasons.append("recovery: the orchestrator never killed the backend")
        elif (summary.get("restarted_state") or {}).get("status") != "running":
            reasons.append("recovery: the backend was not running after the restart")
        # The restart begins a new cgroup, so the counters after the workload cover the second
        # process only. The first one is judged on the snapshot taken just before the kill.
        before = summary.get("before_kill") or {}
        peak, events = before.get("memory.peak"), before.get("memory.events") or {}
        if not (isinstance(peak, int) and 0 < peak <= TARGET):
            reasons.append("recovery: memory.peak before the kill is missing or above target")
        if (events.get("oom"), events.get("oom_kill"), events.get("max")) != ("0", "0", "0"):
            reasons.append("recovery: an OOM event or a memory.max hit was recorded before the kill")
    if require_state and summary.get("measured_state") != require_state:
        reasons.append(f"measured state is {summary.get('measured_state')!r}, the run was required to be {require_state!r}")
    return reasons


def delta_verdict(baseline, candidate):
    """Baseline-versus-candidate comparison of the median peak, or the reasons it cannot be made.

    ``baseline`` and ``candidate`` are lists of run summaries. A comparison needs at least three
    runs per side, all of the baseline-supported workload, all in one and the same measured cache
    state, measured with the same harness and the same driver/gateway image, each with a peak.
    """
    rows = baseline + candidate
    problems = []
    if len(baseline) < 3 or len(candidate) < 3:
        problems.append(f"{len(baseline)} baseline and {len(candidate)} candidate runs; at least three per side are needed")
    modes = {r.get("mode") for r in rows}
    if modes != {"main"}:
        problems.append(f"runs of mode {sorted(str(m) for m in modes)}; only the baseline-supported 'main' workload can be compared")
    states = {r.get("measured_state") for r in rows}
    if len(states) != 1 or None in states:
        problems.append(f"measured cache states differ or are missing: baseline {sorted({str(r.get('measured_state')) for r in baseline})}, "
                        f"candidate {sorted({str(r.get('measured_state')) for r in candidate})}")
    if len({str(r.get("harness_sha256")) for r in rows}) != 1:
        problems.append("the runs were not measured with one and the same harness")
    if len({r.get("tool_image_id") for r in rows}) != 1:
        problems.append("the runs did not use one and the same driver/gateway image")
    peaks = [[(r.get("after_workload") or {}).get("memory.peak") for r in side] for side in (baseline, candidate)]
    if any(not isinstance(p, int) or p <= 0 for side in peaks for p in side):
        problems.append("a run has no memory.peak")
    if problems:
        return {"comparable": False, "problems": problems}
    medians = [int(statistics.median(side)) for side in peaks]
    delta = medians[1] - medians[0]
    return {"comparable": True, "state": states.pop(), "baseline_median": medians[0], "candidate_median": medians[1],
            "delta": delta, "delta_limit": DELTA_LIMIT, "delta_within_limit": delta <= DELTA_LIMIT,
            "baseline_peaks": peaks[0], "candidate_peaks": peaks[1],
            "baseline_over_target": sum(p > TARGET for p in peaks[0]), "candidate_over_target": sum(p > TARGET for p in peaks[1])}
