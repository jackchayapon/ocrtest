"""Negative controls for the resource gate's own verdict (review findings ARC-3 and RES-1).

At c86cb8e a run passed when the kernel counters were inside the limits and no HTTP request had
failed. Nothing looked at what the workload produced: an OCR job that ended ``failed``, a poll
loop that ran out of time, a recovery run in which the backend was never killed, or a recovered
job with lost, repeated or wrong outputs all passed. And a baseline-versus-candidate delta was
taken between runs in different cache states.

Every test below hands scripts/resource_gate/checks.py a synthetic result that is wrong in one
way and requires the matching rejection; the unbroken results are required to pass, so the rules
are not simply rejecting everything. No Docker here: the real runs are in the Resource gate
workflow and in the release evidence.
"""
import copy
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

HARNESS = Path(__file__).resolve().parents[2] / "scripts" / "resource_gate"
spec = importlib.util.spec_from_file_location("resource_gate_checks", HARNESS / "checks.py")
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)

JOB = dict(status="completed", completed_units=240, failed_units=0, attempt_count=1, timed_out=False,
           runs=3, field_outputs=240, field_success=240, monotonic=True)


def main_result():
    """The shape and values of a real, good ``main`` run (release evidence, e.g. cand4-g1)."""
    return dict(
        mode="main", pdf_runs=["success"] * 3, multifield_job=dict(JOB),
        evaluation=dict(per_field_cer_first_run=[0.08, 0, 0, 0, 0.08, 0, 0, 0], whole_document_cer=[0.0, 0.17, 0.21]),
        full_image_job=dict(status="completed", completed_units=3, failed_units=0, timed_out=False),
        full_image_alignment=dict(references=1, confirmed_runs=3, geometry_available=True), full_image_eval=[0.0, 0.2, 0.28],
        excel=dict(per_field=dict(bytes=40_000, pk=True), whole_document=dict(bytes=9_000, pk=True)),
        evaluation_report_bytes=120_000, dataset_export=dict(bytes=300_000, pk=True),
        gateway=dict(calls=90, non_200=0), failures=[])


def v3_result():
    score = dict(contract_version=2, contract_revision=2, cer=0.2, character_edits=5, gt_characters=25)
    return dict(main_result(), mode="v3", v3=dict(
        job=dict(status="completed", completed_units=3, failed_units=0, timed_out=False),
        alignment_v2=dict(references=1, previews=3, confirmed=3, prediction_units=["detector_boxes", "detector_boxes", "ocr_lines"],
                          scores=[dict(score, cer=0.0, character_edits=0), dict(score), dict(score)]),
        split_merge=dict(references=3, units=1, saved=True, kinds=["merge"], character_edits=1, cer=0.04),
        analytics={name: dict(status=200) for name in ("errors_v1", "calibration_v1", "calibration_v2", "comparison_v2", "matrix_v2")}
        | dict(errors_v2=dict(status=200, contract_version=2, total=7), summary_v2=dict(status=200, evaluated_results=4)),
        excel_v2=dict(bytes=9_000, pk=True)))


def adversarial_result():
    return dict(mode="adversarial", failures=[], adversarial=dict(
        high_cardinality=dict(ocr_characters=30_000, distinct=30_000, status=200, character_edits=[30] * 3, gt_characters=[30_000] * 3),
        oversized_ground_truth=dict(characters=100_001, status=422),
        text_only_maximum=dict(ocr_lines=128, ocr_characters=32_640, references=128, prediction_units="ocr_lines", units=128,
                               saved=True, character_edits=128, gt_characters=32_640),
        text_only_refused={"129": dict(ocr_lines=129, preview_status=422, save_status=422),
                           "16000": dict(ocr_lines=16_000, preview_status=422, save_status=422)},
        healthy_after=True))


def mismatch_result():
    return dict(mode="mismatch", failures=[], mismatch=dict(
        characters=50_000, status=200, character_edits=[50_000] * 3, gt_characters=[50_000] * 3, healthy_after=True))


def recovery_result():
    return dict(mode="recover", failures=[], recovery=dict(
        status="completed", attempt_count=2, completed_units=120, failed_units=0, timed_out=False, kill_requested=True,
        kill_at_units=30, preserved_before_kill=30, preserved_after=30, persisted=120, unique=120, expected=120,
        correct_text=120, monotonic=True))


def scale_result(mode):
    fields, pipelines = checks.SCALES[mode]
    units = fields * pipelines
    return dict(mode=mode, failures=[], detail_fields=fields, scale_job=dict(
        JOB, completed_units=units, runs=pipelines, field_outputs=units, field_success=units, unique_outputs=units))


RESULTS = dict(main=main_result, v3=v3_result, adversarial=adversarial_result, mismatch=mismatch_result, recover=recovery_result,
               **{mode: (lambda mode=mode: scale_result(mode)) for mode in ("scale-1x1", "scale-20x1", "scale-40x3", "scale-80x3")})
EVENTS = {"low": "0", "high": "0", "max": "0", "oom": "0", "oom_kill": "0"}
LIMITS = {"memory.max": "512000000", "memory.swap.max": "0", "cpu.max": "100000 100000"}


def run_summary(mode="main", *, peak=397_000_000, lag=0.31, events=None, driver=None, state="gate-equivalent", **extra):
    """An orchestrator summary built the way orchestrate.py builds it, from raw counters."""
    driver = RESULTS[mode]() if driver is None else driver
    after = {"memory.peak": peak, "memory.events": dict(EVENTS, **(events or {}))}
    summary = dict(mode=mode, startup=dict(LIMITS), driver_exit=0, after_workload=after, measured_state=state,
                   container_state_end=dict(status="running", oom_killed="false"), password_seen_in_logs=False,
                   harness_sha256={"driver.py": "a", "checks.py": "b"}, tool_image_id="sha256:tool")
    if mode == "recover":
        summary.update(before_kill={"memory.peak": 380_000_000, "memory.events": dict(EVENTS)},
                       killed_state=dict(status="exited", oom_killed="false"), restarted_state=dict(status="running"))
    summary.update(extra)
    summary["gate"] = checks.gate_facts(summary.get("after_workload"), summary.get("container_state_end"), lag, driver)
    return summary, driver


def verdict(mode="main", require_state=None, **kw):
    summary, driver = run_summary(mode, **kw)
    return checks.gate_failures(summary, driver, mode=mode, require_state=require_state)


def has(reasons, text):
    return any(text in reason for reason in reasons)


@pytest.mark.parametrize("mode", ["main", "v3", "adversarial", "mismatch", "recover",
                                  "scale-1x1", "scale-20x1", "scale-40x3", "scale-80x3"])
def test_an_unbroken_run_of_every_mode_passes(mode):
    assert checks.workload_failures(mode, RESULTS[mode]()) == []
    assert verdict(mode) == []
    assert verdict(mode, require_state="gate-equivalent") == []


def test_the_scale_points_are_the_v32_profiling_points_and_80x3_is_the_capacity():
    v32 = {"scale-1x1": (1, 1), "scale-20x1": (20, 1), "scale-40x3": (40, 3), "scale-80x3": (80, 3)}
    assert {m: checks.SCALES[m] for m in v32} == v32
    assert checks.SCALES_V34 == {"scale-20x5": (20, 5), "scale-80x5": (80, 5), "scale-120x5": (120, 5),
                                 "scale-240x5": (240, 5), "scale-300x5": (300, 5), "scale-480x5": (480, 5)}
    assert set(checks.SCALES) <= set(checks.MODES) and all(checks.COMPARISON[m] == "baseline-supported" for m in v32)
    assert all(checks.COMPARISON[m] == "candidate-only" for m in checks.SCALES_V34)


@pytest.mark.parametrize("key,value,reason", [
    ("status", "failed", "job status is 'failed'"),
    ("completed_units", 119, "119 units completed, expected 120"),
    ("failed_units", 1, "1 units failed"),
    ("timed_out", True, "did not finish inside the poll window"),
    ("monotonic", False, "progress went backwards"),
    ("field_outputs", 119, "expected 3 / 120 / 120 / 120"),
    ("field_success", 118, "expected 3 / 120 / 120 / 120"),
    ("unique_outputs", 119, "expected 3 / 120 / 120 / 120"),
    ("runs", 2, "expected 3 / 120 / 120 / 120"),
])
def test_a_scale_point_that_did_not_do_the_whole_job_fails(key, value, reason):
    result = scale_result("scale-40x3")
    result["scale_job"][key] = value
    assert has(checks.workload_failures("scale-40x3", result), reason)
    assert has(verdict("scale-40x3", driver=result), reason)


def test_a_scale_point_without_its_job_or_detail_fails():
    assert has(checks.workload_failures("scale-1x1", dict(mode="scale-1x1", failures=[], detail_fields=1)), "job was not created")
    assert has(checks.workload_failures("scale-20x1", dict(scale_result("scale-20x1"), detail_fields=19)), "lists 19 Fields, expected 20")


def test_the_limits_are_the_owner_decision_and_nothing_else():
    assert (checks.LIMIT, checks.TARGET, checks.LAG_LIMIT, checks.DELTA_LIMIT) == (512_000_000, 409_600_000, 1.0, 4_096_000)


# ---- absolute limits ----------------------------------------------------------------------------
@pytest.mark.parametrize(("change", "reason"), [
    (dict(peak=409_600_001), "memory.peak missing or above target"),
    (dict(peak=None), "memory.peak missing or above target"),
    (dict(peak=0), "memory.peak missing or above target"),
    (dict(events={"oom": "1"}), "OOM event recorded"),
    (dict(events={"oom_kill": "1"}), "OOM event recorded"),
    (dict(container_state_end=dict(status="exited", oom_killed="true")), "OOM event recorded"),
    (dict(events={"max": "3"}), "memory.max was hit"),
    (dict(lag=1.0001), "event-loop lag missing or above limit"),
    (dict(lag=None), "event-loop lag missing or above limit"),  # no samples at all
    (dict(after_workload=None), "memory.peak missing or above target"),  # no evidence is not a pass
    (dict(driver_exit=1), "driver did not finish cleanly"),
    (dict(driver_timeout=True), "driver did not finish cleanly"),
    (dict(orchestrator_error="RuntimeError('compose up failed')"), "orchestrator error"),
    (dict(password_seen_in_logs=True), "credential appeared in logs"),
    (dict(startup=dict(LIMITS, **{"memory.max": "1073741824"})), "did not run under the gate limits"),
    (dict(startup=dict(LIMITS, **{"memory.swap.max": "max"})), "did not run under the gate limits"),
    (dict(startup=dict(LIMITS, **{"cpu.max": "200000 100000"})), "did not run under the gate limits"),
    (dict(startup=None), "did not run under the gate limits"),
])
def test_a_violated_limit_or_missing_evidence_fails_the_run(change, reason):
    assert has(verdict(**change), reason), verdict(**change)


def test_the_boundary_values_themselves_pass():
    assert verdict(peak=409_600_000, lag=1.0) == []


def test_a_run_without_a_driver_result_fails():
    summary, _ = run_summary()
    summary["gate"] = checks.gate_facts(summary["after_workload"], summary["container_state_end"], 0.3, {})
    reasons = checks.gate_failures(summary, {}, mode="main")
    assert has(reasons, "no driver result") and has(reasons, "workload reported failures or no result")


# ---- ARC-3: the workload outcome ----------------------------------------------------------------
def broken(mode, path, value):
    result = RESULTS[mode]()
    target = result
    for key in path[:-1]:
        target = target[key]
    if value is KeyError:
        del target[path[-1]]
    else:
        target[path[-1]] = value
    return result


MAIN_BREAKS = [
    (("multifield_job", "status"), "failed", "job status is 'failed'"),
    (("multifield_job", "status"), "running", "job status is 'running'"),
    (("multifield_job", "timed_out"), True, "did not finish inside the poll window"),
    (("multifield_job", "completed_units"), 239, "239 units completed, expected 240"),
    (("multifield_job", "failed_units"), 1, "1 units failed"),
    (("multifield_job", "field_success"), 239, "expected 3 / 240 / 240"),
    (("multifield_job", "monotonic"), False, "progress went backwards"),
    (("multifield_job",), None, "the job was not created"),
    (("pdf_runs",), ["success", "failed", "success"], "pdf: run statuses"),
    (("evaluation", "whole_document_cer"), None, "scores are missing"),
    (("full_image_job", "status"), "failed", "full_image_job: job status is 'failed'"),
    (("full_image_alignment", "confirmed_runs"), 2, "not confirmed for all three runs"),
    (("full_image_eval",), [0.0, None, 0.2], "scores after the confirmed correspondence are missing"),
    (("excel", "whole_document"), KeyError, "Excel export is missing"),
    (("dataset_export",), None, "dataset export is missing"),
    (("evaluation_report_bytes",), None, "evaluation report is missing"),
    (("gateway", "non_200"), 1, "synthetic gateway answered a request with an error"),
]


@pytest.mark.parametrize(("path", "value", "reason"), MAIN_BREAKS, ids=[f"{'.'.join(p)}={v!r}" for p, v, _ in MAIN_BREAKS])
def test_a_main_workload_that_did_not_do_its_job_fails(path, value, reason):
    driver = broken("main", path, value)
    assert has(checks.workload_failures("main", driver), reason), checks.workload_failures("main", driver)
    # On the host as well, from the driver's raw result, although the driver reported no failure
    # and every memory counter is inside the limits.
    assert has(verdict(driver=driver), "outcome: ")


def legacy_gate_failures(summary):
    """The complete rule set of orchestrate.py at c86cb8e, copied for the control below."""
    gate = summary["gate"]
    return [reason for reason, is_broken in (
        ("orchestrator error", bool(summary.get("orchestrator_error"))),
        ("driver did not finish cleanly", summary.get("driver_exit") != 0 or bool(summary.get("driver_timeout"))),
        ("memory.peak missing or above target", not gate["peak_le_target"]),
        ("OOM event recorded", gate["oom"] != "0" or gate["oom_kill"] != "0" or gate["oom_killed_flag"] != "false"),
        ("memory.max was hit", gate["events_max"] != "0"),
        ("event-loop lag missing or above limit", not gate["lag_le_limit"]),
        ("workload reported failures or no result", gate["driver_failures"] != 0),
        ("credential appeared in logs", bool(summary.get("password_seen_in_logs"))),
    ) if is_broken]


def test_the_reviewed_rules_passed_every_one_of_these_broken_runs():
    """What ARC-3 is about, shown on the same inputs: the old rules find nothing wrong with them."""
    accepted = 0
    for path, value, _ in MAIN_BREAKS:
        summary, _ = run_summary(driver=broken("main", path, value))
        accepted += legacy_gate_failures(summary) == []
    summary, _ = run_summary("recover", driver=broken("recover", ("recovery", "kill_requested"), False), killed_state=None)
    assert legacy_gate_failures(summary) == [] and accepted == len(MAIN_BREAKS)


RECOVERY_BREAKS = [
    ("status", "failed", "job status is 'failed'"),
    ("timed_out", True, "did not finish inside the poll window"),
    ("kill_requested", False, "the backend was never killed"),
    ("attempt_count", 1, "attempt count is 1"),
    ("preserved_before_kill", 0, "0 outputs were committed before the kill"),
    ("preserved_after", 29, "29 of the 30 outputs committed before the kill are still there"),  # lost checkpoint
    ("persisted", 119, "119 outputs stored"),  # lost unit
    ("unique", 119, "a unit was stored twice"),  # duplicated unit
    ("correct_text", 119, "carry the right text"),  # wrong output
    ("completed_units", 119, "119 units completed, expected 120"),
    ("failed_units", 2, "2 units failed"),
    ("monotonic", False, "progress went backwards"),
    ("expected", 0, "expected 0 (120)"),
]


@pytest.mark.parametrize(("key", "value", "reason"), RECOVERY_BREAKS, ids=[f"{k}={v!r}" for k, v, _ in RECOVERY_BREAKS])
def test_an_incorrect_recovery_fails(key, value, reason):
    driver = broken("recover", ("recovery", key), value)
    assert has(checks.recovery_failures(driver["recovery"]), reason), checks.recovery_failures(driver["recovery"])
    assert has(verdict("recover", driver=driver), "outcome: recovery")


@pytest.mark.parametrize(("change", "reason"), [
    (dict(killed_state=None), "the orchestrator never killed the backend"),
    (dict(restarted_state=dict(status="exited")), "the backend was not running after the restart"),
    (dict(before_kill={"memory.peak": 409_600_001, "memory.events": EVENTS}), "memory.peak before the kill is missing or above target"),
    (dict(before_kill={"memory.peak": 380_000_000, "memory.events": dict(EVENTS, oom_kill="1")}), "before the kill"),
    (dict(before_kill=None), "memory.peak before the kill is missing or above target"),
])
def test_a_recovery_run_without_a_real_kill_and_restart_fails(change, reason):
    assert has(verdict("recover", **change), reason), verdict("recover", **change)


def test_a_missing_recovery_result_fails():
    assert checks.recovery_failures(None) == ["recovery: no result"]
    assert has(verdict("recover", driver=dict(mode="recover", failures=[])), "recovery: no result")


V3_BREAKS = [
    (("v3", "job", "status"), "failed", "v3 job: job status is 'failed'"),
    (("v3", "alignment_v2", "confirmed"), 2, "3 previews / 2 confirmations"),
    (("v3", "alignment_v2", "prediction_units"), ["detector_boxes"] * 3, "two detector runs and one text-only run"),
    (("v3", "alignment_v2", "scores"), [dict(contract_version=1, cer=0.0)] * 3, "no Evaluation Contract v2 (revision 2) score"),
    (("v3", "split_merge", "character_edits"), 0, "scored with one edit"),
    (("v3", "split_merge", "kinds"), ["one_to_one"], "scored with one edit"),
    (("v3", "analytics", "calibration_v2", "status"), 500, "calibration_v2 did not answer 200"),
    (("v3", "analytics", "errors_v2", "total"), 0, "the v2 Error Analysis cohort has no events"),
    (("v3", "analytics", "summary_v2", "evaluated_results"), 2, "does not hold the three v2 results"),
    (("v3", "excel_v2"), None, "Excel export of the v2 evaluation is missing"),
    (("multifield_job", "status"), "failed", "multifield_job: job status is 'failed'"),  # the original workload still counts
]


@pytest.mark.parametrize(("path", "value", "reason"), V3_BREAKS, ids=[f"{'.'.join(p)}={v!r}"[:60] for p, v, _ in V3_BREAKS])
def test_a_v3_workload_that_did_not_do_its_job_fails(path, value, reason):
    driver = broken("v3", path, value)
    assert has(checks.workload_failures("v3", driver), reason), checks.workload_failures("v3", driver)


ADVERSARIAL_BREAKS = [
    (("adversarial", "high_cardinality", "status"), 500, "expected 200 and 30 / 30,000"),
    (("adversarial", "high_cardinality", "character_edits"), [30, 30, 29], "expected 200 and 30 / 30,000"),
    (("adversarial", "high_cardinality", "distinct"), 10, "was not 30,000 different code points"),  # the input never had the size
    (("mismatch", "status"), 500, "expected 200 and 50,000 / 50,000"),
    (("mismatch", "character_edits"), [50_000, 50_000, 49_999], "expected 200 and 50,000 / 50,000"),
    (("mismatch", "healthy_after"), False, "mismatch: the service did not answer the health check"),
    (("adversarial", "oversized_ground_truth", "status"), 200, "100,001 character Ground Truth was answered 200"),
    (("adversarial", "text_only_maximum", "units"), 100, "was not 128 stored OCR lines"),  # a shortened input
    (("adversarial", "text_only_maximum", "character_edits"), 127, "expected 128 / 32,640"),
    (("adversarial", "text_only_maximum", "saved"), False, "expected 128 / 32,640"),
    (("adversarial", "text_only_refused", "129", "preview_status"), 200, "129 OCR lines was answered 200 / 422"),
    (("adversarial", "text_only_refused", "16000", "save_status"), 200, "16,000 OCR lines was answered 422 / 200"),
    (("adversarial", "text_only_refused", "16000", "ocr_lines"), 1, "16,000 OCR lines"),  # the input never reached the size
    (("adversarial", "healthy_after"), False, "did not answer the health check afterwards"),
]


@pytest.mark.parametrize(("path", "value", "reason"), ADVERSARIAL_BREAKS, ids=[f"{'.'.join(p)}={v!r}"[:70] for p, v, _ in ADVERSARIAL_BREAKS])
def test_an_adversarial_workload_with_a_wrong_answer_fails(path, value, reason):
    driver = broken(path[0], path, value)
    assert has(checks.workload_failures(path[0], driver), reason), checks.workload_failures(path[0], driver)


# ---- RES-1: which runs may be compared ----------------------------------------------------------
def test_a_run_in_another_cache_state_than_required_fails():
    reasons = verdict(state="cold", require_state="gate-equivalent")
    assert reasons == ["measured state is 'cold', the run was required to be 'gate-equivalent'"]
    assert verdict(state="cold") == []  # without the requirement the absolute gates alone decide


def runs(peaks, **kw):
    return [run_summary(peak=peak, **kw)[0] for peak in peaks]


def test_the_delta_of_matched_runs_is_the_difference_of_the_medians():
    result = checks.delta_verdict(runs([396_000_000, 398_000_000, 397_000_000]), runs([400_000_000, 399_000_000, 401_500_000]))
    assert result["comparable"] and (result["baseline_median"], result["candidate_median"]) == (397_000_000, 400_000_000)
    assert result["delta"] == 3_000_000 and result["delta_within_limit"] is True and result["state"] == "gate-equivalent"
    assert checks.delta_verdict(runs([397_000_000] * 3), runs([401_096_000] * 3))["delta_within_limit"] is True  # exactly 4,096,000
    over = checks.delta_verdict(runs([397_000_000] * 3), runs([401_096_001] * 3))
    assert over["comparable"] and over["delta"] == 4_096_001 and over["delta_within_limit"] is False


def test_runs_above_the_target_are_counted_not_hidden_by_the_median():
    result = checks.delta_verdict(runs([397_000_000] * 3), runs([398_000_000, 398_000_000, 417_984_512]))
    assert result["delta"] == 1_000_000 and result["candidate_over_target"] == 1 and result["baseline_over_target"] == 0


@pytest.mark.parametrize(("baseline", "candidate", "problem"), [
    (dict(state="cold"), dict(state="gate-equivalent"), "measured cache states differ"),  # the RES-1 comparison
    (dict(state="gate-equivalent"), dict(state="natural"), "measured cache states differ"),
    (dict(state=None), dict(state=None), "measured cache states differ or are missing"),
    (dict(), dict(mode="v3"), "only the baseline-supported 'main' workload can be compared"),
    (dict(), dict(harness_sha256={"driver.py": "other"}), "not measured with one and the same harness"),
    (dict(), dict(tool_image_id="sha256:other"), "did not use one and the same driver/gateway image"),
    (dict(), dict(peak=None), "a run has no memory.peak"),
])
def test_runs_that_do_not_match_are_not_compared(baseline, candidate, problem):
    def side(change):
        change = dict(change)
        mode = change.pop("mode", "main")
        rows = runs([change.pop("peak", 397_000_000)] * 3, **{k: change.pop(k) for k in ("state",) if k in change})
        for row in rows:
            row["mode"] = mode
            row.update(change)
        return rows
    result = checks.delta_verdict(side(baseline), side(candidate))
    assert result["comparable"] is False and "delta" not in result
    assert has(result["problems"], problem), result["problems"]


def test_one_run_per_side_is_not_a_comparison():
    result = checks.delta_verdict(runs([397_000_000]), runs([398_000_000]))
    assert result["comparable"] is False and has(result["problems"], "at least three per side")


def test_one_mixed_state_run_spoils_the_set():
    baseline = runs([397_000_000] * 2) + runs([410_000_000], state="cold")
    assert checks.delta_verdict(baseline, runs([398_000_000] * 3))["comparable"] is False


# ---- compare.py: the report over stored summaries ------------------------------------------------
def compare(tmp_path, summaries, *arguments):
    for label, summary in summaries.items():
        (tmp_path / label).mkdir()
        (tmp_path / label / "summary.json").write_text(json.dumps(summary), encoding="utf-8")
    return subprocess.run([sys.executable, str(HARNESS / "compare.py"), *arguments], capture_output=True, text=True, check=False,
                          encoding="utf-8", env={"RESOURCE_GATE_OUT": str(tmp_path), "PYTHONIOENCODING": "utf-8", "SYSTEMROOT": "C:\\Windows"})


def stored(**kw):
    summary, driver = run_summary(**kw)
    summary["gate_failures"] = checks.gate_failures(summary, driver, mode=summary["mode"])
    return summary


def test_compare_reports_a_run_without_evidence_instead_of_crashing(tmp_path):
    """At c86cb8e the table line raised on a run without memory.peak (an aborted run), and the
    step that prints the summary failed for every other run with it."""
    done = compare(tmp_path, {"ok-1": stored(), "broken-1": stored(after_workload=None, orchestrator_error="RuntimeError('x')")},
                   "ok-1", "broken-1", "absent-1")
    assert done.returncode == 0, done.stderr
    assert "ok-1         PASS" in done.stdout and "broken-1     FAIL" in done.stdout and "peak=n/a" in done.stdout
    assert "FAIL: orchestrator error" in done.stdout and "absent-1: no summary" in done.stdout


def test_compare_refuses_a_delta_across_cache_states_and_enforces_the_limit(tmp_path):
    base = {f"b{i}": stored(peak=397_000_000 + i) for i in range(3)}
    cold = {f"c{i}": stored(peak=398_000_000 + i, state="cold") for i in range(3)}
    warm = {f"w{i}": stored(peak=398_000_000 + i) for i in range(3)}
    heavy = {f"h{i}": stored(peak=402_000_000 + i) for i in range(3)}
    sets = {**base, **cold, **warm, **heavy}
    mixed = compare(tmp_path, sets, "--baseline=b0,b1,b2", "--candidate=c0,c1,c2", "--enforce")
    assert mixed.returncode == 1 and "delta: NOT COMPARABLE" in mixed.stdout and "measured cache states differ" in mixed.stdout
    matched = subprocess.run([sys.executable, str(HARNESS / "compare.py"), "--baseline=b0,b1,b2", "--candidate=w0,w1,w2", "--enforce"],
                             capture_output=True, text=True, check=False, encoding="utf-8",
                             env={"RESOURCE_GATE_OUT": str(tmp_path), "PYTHONIOENCODING": "utf-8", "SYSTEMROOT": "C:\\Windows"})
    assert matched.returncode == 0, matched.stdout + matched.stderr
    assert "= +1,000,000 B (limit 4,096,000): within the limit" in matched.stdout
    above = subprocess.run([sys.executable, str(HARNESS / "compare.py"), "--baseline=b0,b1,b2", "--candidate=h0,h1,h2", "--enforce"],
                           capture_output=True, text=True, check=False, encoding="utf-8",
                           env={"RESOURCE_GATE_OUT": str(tmp_path), "PYTHONIOENCODING": "utf-8", "SYSTEMROOT": "C:\\Windows"})
    assert above.returncode == 1 and "= +5,000,000 B (limit 4,096,000): ABOVE THE LIMIT" in above.stdout


def test_results_are_not_shared_between_tests():
    assert copy.deepcopy(main_result()) == main_result() and main_result() is not main_result()
