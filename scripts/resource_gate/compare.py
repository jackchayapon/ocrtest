"""Tabulate resource-gate runs from their summary.json files (host side, stdlib only).

    python compare.py gate-1 gate-2 gate-3 [--json=out.json]
    python compare.py --baseline=base-1,base-2,base-3 --candidate=cand-1,cand-2,cand-3 [--enforce]

Every run is printed, passed or not, with the cache state it really measured. A baseline-versus-
candidate delta is printed only when checks.delta_verdict accepts the two sets as comparable
(same baseline-supported workload, same measured state, same harness, same driver/gateway image,
at least three runs per side); otherwise the reasons are printed instead of a number.
``--enforce`` exits 1 when the comparison cannot be made or the delta is above 4,096,000 B.
"""
import json
import os
import statistics
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks  # found through the path added above

EVIDENCE = Path(os.environ.get("RESOURCE_GATE_OUT") or Path(__file__).resolve().parent.parent.parent / ".runtime" / "resource-gate")


def option(name):
    return next((a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith(f"--{name}=")), None)


def number(value):
    return f"{value:,}" if isinstance(value, (int, float)) and not isinstance(value, bool) else "n/a"


def load(label):
    path = EVIDENCE / label / "summary.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None


def row_of(label, s):
    # An aborted run has some of these missing or empty; it is still listed.
    after, before, start = (s.get(key) or {} for key in ("after_workload", "before_workload", "startup"))
    obs, gate, drv, phases = (s.get(key) or {} for key in ("observer", "gate", "driver", "phases"))
    peak = after.get("memory.peak") or None
    return {
        "label": label, "mode": s.get("mode"), "comparison": s.get("comparison") or checks.COMPARISON.get(s.get("mode")),
        "image": (s.get("image_id") or "")[7:19], "topup": s.get("topup_target"),
        "state": s.get("measured_state", "not recorded"), "verdict": "PASS" if s.get("gate_failures") == [] else "FAIL" if isinstance(s.get("gate_failures"), list) else "NO-VERDICT",
        "gate_failures": s.get("gate_failures"),
        "peak": peak, "headroom_pct": gate.get("headroom_pct_of_limit"),
        "to_target": checks.TARGET - peak if peak else None,
        "startup_current": start.get("memory.current"), "startup_file": start.get("memory.stat", {}).get("file"),
        "pre_file": before.get("memory.stat", {}).get("file"), "pre_anon": before.get("memory.stat", {}).get("anon"),
        "pre_current": before.get("memory.current"),
        "max_anon": max((p.get("max_anon") or 0 for p in phases.values()), default=None),
        "max_file": max((p.get("max_file") or 0 for p in phases.values()), default=None),
        "max_kernel": max((p.get("max_kernel") or 0 for p in phases.values()), default=None),
        "max_rss": obs.get("max_rss"), "max_rss_anon": obs.get("max_rss_anon"), "max_rss_file": obs.get("max_rss_file"),
        "max_native_in_use": obs.get("max_native_in_use"), "max_native_free": obs.get("max_native_free"),
        "top_phase": max(phases, key=lambda n: phases[n].get("max_current") or 0) if phases else None,
        "top_sample": obs.get("max_current_sample"),
        "lag": obs.get("max_lag_s"), "lag250": obs.get("lag_over_250ms"),
        "oom": gate.get("oom"), "oom_kill": gate.get("oom_kill"), "max_events": gate.get("events_max"),
        "oom_flag": gate.get("oom_killed_flag"), "failures": gate.get("driver_failures"),
        "cpu_s": round(int(after.get("cpu.stat", {}).get("usage_usec", 0)) / 1e6, 1),
        "throttled": after.get("cpu.stat", {}).get("nr_throttled"),
        "wall_s": round(s.get("finished", 0) - s.get("started", 0), 1),
        "sql": sum(p.get("sql") or 0 for p in phases.values()),
        "job": (drv.get("multifield_job") or drv.get("recovery") or {}),
        "phase_peaks": {n: p.get("max_current") for n, p in phases.items()},
        "phase_wall": {n: p.get("wall_s") for n, p in phases.items()},
        "phase_lag": {n: p.get("max_lag_s") for n, p in phases.items()},
        "phase_cpu": {n: p.get("cpu_s") for n, p in phases.items()},
        "error": s.get("orchestrator_error"),
    }


sides = {side: [label for label in (option(side) or "").split(",") if label] for side in ("baseline", "candidate")}
labels = [a for a in sys.argv[1:] if not a.startswith("--")] + sides["baseline"] + sides["candidate"]
summaries, rows = {}, []
for label in dict.fromkeys(labels):
    summary = load(label)
    if summary is None:
        print(f"{label}: no summary")
        continue
    summaries[label] = summary
    rows.append(row_of(label, summary))

for r in rows:
    print(f"{r['label']:12s} {r['verdict']} mode={r['mode']} ({r['comparison']}) img={r['image']} topup={r['topup']} state={r['state']} "
          f"peak={number(r['peak'])} headroom={r['headroom_pct']}% to_target={number(r['to_target'])} top={r['top_phase']} "
          f"anon={number(r['max_anon'])} file={number(r['max_file'])} kern={number(r['max_kernel'])} rss={number(r['max_rss'])} "
          f"rss_anon={number(r['max_rss_anon'])} native_in_use={number(r['max_native_in_use'])} native_free={number(r['max_native_free'])} "
          f"lag={r['lag']} oom={r['oom']}/{r['oom_kill']} max_ev={r['max_events']} fail={r['failures']} cpu={r['cpu_s']}s thr={r['throttled']} sql={r['sql']} "
          f"job={r['job'].get('status')}/{r['job'].get('elapsed_s')}s attempts={r['job'].get('attempt_count')} err={r['error']}")
    print(f"             pre: current={number(r['pre_current'])} file={number(r['pre_file'])} anon={number(r['pre_anon'])}  top_sample={r['top_sample']}")
    print("             phase max_current: " + " ".join(f"{n}={number(v)}" for n, v in r["phase_peaks"].items() if v))
    for reason in r["gate_failures"] or []:
        print(f"             FAIL: {reason}")

# Statistics only inside one image, mode and measured state: a median over mixed states means nothing.
groups = {}
for r in rows:
    if r["peak"]:
        groups.setdefault((r["image"], r["mode"], r["state"]), []).append(r["peak"])
for (image, mode, state), peaks in groups.items():
    if len(peaks) > 1:
        print(f"\nimg={image} mode={mode} state={state}: n={len(peaks)} min={min(peaks):,} max={max(peaks):,} spread={max(peaks) - min(peaks):,} "
              f"median={int(statistics.median(peaks)):,} mean={int(statistics.mean(peaks)):,} stdev={int(statistics.stdev(peaks)):,} "
              f"over_target={sum(p > checks.TARGET for p in peaks)}")

verdict = None
if sides["baseline"] or sides["candidate"]:
    missing = [label for side in sides.values() for label in side if label not in summaries]
    verdict = checks.delta_verdict([summaries[label] for label in sides["baseline"] if label in summaries],
                                   [summaries[label] for label in sides["candidate"] if label in summaries])
    if missing:
        verdict = {"comparable": False, "problems": [f"no summary for {', '.join(missing)}", *verdict.get("problems", [])]}
    if verdict["comparable"]:
        print(f"\ndelta ({verdict['state']}, median of {len(verdict['baseline_peaks'])} vs {len(verdict['candidate_peaks'])} runs): "
              f"baseline {verdict['baseline_median']:,} -> candidate {verdict['candidate_median']:,} = {verdict['delta']:+,} B "
              f"(limit {verdict['delta_limit']:,}): {'within the limit' if verdict['delta_within_limit'] else 'ABOVE THE LIMIT'}; "
              f"runs above the {checks.TARGET:,} B target: baseline {verdict['baseline_over_target']}, candidate {verdict['candidate_over_target']}")
    else:
        print("\ndelta: NOT COMPARABLE - " + "; ".join(verdict["problems"]))
out = option("json")
if out:
    Path(out).write_text(json.dumps({"runs": rows, "delta": verdict}, indent=1), encoding="utf-8")
if "--enforce" in sys.argv and verdict is not None and not (verdict["comparable"] and verdict["delta_within_limit"]):
    sys.exit(1)
