"""Tabulate resource-gate runs from their summary.json files (host side, stdlib only).

    python compare.py gate-1 gate-2 gate-3 [--json out.json]
"""
import json
import os
import statistics
import sys
from pathlib import Path

EVIDENCE = Path(os.environ.get("RESOURCE_GATE_OUT") or Path(__file__).resolve().parent.parent.parent / ".runtime" / "resource-gate")
labels = [a for a in sys.argv[1:] if not a.startswith("--")]
rows = []
for label in labels:
    path = EVIDENCE / label / "summary.json"
    if not path.exists():
        print(f"{label}: no summary")
        continue
    s = json.loads(path.read_text(encoding="utf-8"))
    after, before, start = s.get("after_workload", {}), s.get("before_workload", {}), s.get("startup", {})
    obs, gate, drv = s.get("observer", {}), s.get("gate", {}), s.get("driver", {})
    phases = s.get("phases", {})
    top_phase = max(phases, key=lambda n: phases[n].get("max_current") or 0) if phases else None
    rows.append({
        "label": label, "image": s.get("image_id", "")[7:19], "topup": s.get("topup_target"),
        "state": s.get("measured_state", "not recorded"),
        "peak": after.get("memory.peak"), "headroom_pct": gate.get("headroom_pct_of_limit"),
        "to_target": 409_600_000 - after["memory.peak"] if after.get("memory.peak") else None,
        "startup_current": start.get("memory.current"), "startup_file": start.get("memory.stat", {}).get("file"),
        "pre_file": before.get("memory.stat", {}).get("file"), "pre_anon": before.get("memory.stat", {}).get("anon"),
        "pre_current": before.get("memory.current"),
        "max_anon": max((p.get("max_anon") or 0 for p in phases.values()), default=None),
        "max_file": max((p.get("max_file") or 0 for p in phases.values()), default=None),
        "max_kernel": max((p.get("max_kernel") or 0 for p in phases.values()), default=None),
        "max_rss": obs.get("max_rss"), "top_phase": top_phase,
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
        "error": s.get("orchestrator_error"),
    })

for r in rows:
    print(f"{r['label']:10s} img={r['image']} topup={r['topup']} state={r['state']} peak={r['peak']:,} headroom={r['headroom_pct']}% to_target={r['to_target']:,} "
          f"top={r['top_phase']} anon={r['max_anon']:,} file={r['max_file']:,} kern={r['max_kernel']:,} rss={r['max_rss']:,} "
          f"lag={r['lag']} oom={r['oom']}/{r['oom_kill']} max_ev={r['max_events']} fail={r['failures']} cpu={r['cpu_s']}s thr={r['throttled']} sql={r['sql']} "
          f"job={r['job'].get('status')}/{r['job'].get('elapsed_s')}s attempts={r['job'].get('attempt_count')} err={r['error']}")
    print(f"           pre: current={r['pre_current']:,} file={r['pre_file']:,} anon={r['pre_anon']:,}  top_sample={r['top_sample']}")
    print("           phase max_current: " + " ".join(f"{n}={v:,}" for n, v in r["phase_peaks"].items() if v))
peaks = [r["peak"] for r in rows if r["peak"]]
if len(peaks) > 1:
    print(f"\nn={len(peaks)} min={min(peaks):,} max={max(peaks):,} spread={max(peaks) - min(peaks):,} "
          f"median={int(statistics.median(peaks)):,} mean={int(statistics.mean(peaks)):,} stdev={int(statistics.stdev(peaks)):,}")
out = [a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith("--json=")]
if out:
    Path(out[0]).write_text(json.dumps(rows, indent=1), encoding="utf-8")
