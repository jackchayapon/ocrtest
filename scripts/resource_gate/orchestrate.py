"""Resource-gate orchestrator (stdlib only, Windows/Linux/macOS hosts, Linux Docker engine).

One invocation = one independent run in its own compose project: fresh containers, fresh
volumes, fresh database, internal network, no published ports, synthetic gateway. Only the
resources of that project are removed afterwards.

    python orchestrate.py --image IMG --label gate-1 --mode main    --topup 220000000 --enforce
    python orchestrate.py --image IMG --label cold-1 --mode main    --topup 0 --cold
    python orchestrate.py --image IMG --label rec-1  --mode recover --topup 220000000 --enforce
    python orchestrate.py --image IMG --label v3-1   --mode v3      --topup 220000000 --enforce
    python orchestrate.py --image IMG --label adv-1  --mode adversarial --topup 220000000 --enforce

Whether a run passed is decided by checks.py from the kernel's counters and from what the
workload really did; this file only collects the evidence.

Environment (all optional):
    RESOURCE_GATE_DOCKER          docker executable (default: ``docker`` on PATH)
    RESOURCE_GATE_DOCKER_CONTEXT  docker context to use (default: the current one)
    RESOURCE_GATE_OUT             evidence directory (default: <repo>/.runtime/resource-gate)

The throwaway database password exists only in this process's environment. See README.md.
"""
import argparse
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
from itertools import pairwise
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True  # the harness directory is hashed and mounted read-only; keep it clean
sys.path.insert(0, str(HERE))
import checks  # found through the path added above

EVIDENCE = Path(os.environ.get("RESOURCE_GATE_OUT") or HERE.parent.parent / ".runtime" / "resource-gate")
CONTEXT = os.environ.get("RESOURCE_GATE_DOCKER_CONTEXT")
# Owner decision D-9 (checks.py): 512,000,000 B hard limit, 1 vCPU, no swap; peak target
# 409,600,000 B; event-loop lag at most one second. Measured, never adjusted to make a run pass.
LIMIT, TARGET, LAG_LIMIT = checks.LIMIT, checks.TARGET, checks.LAG_LIMIT

parser = argparse.ArgumentParser()
parser.add_argument("--image", required=True, help="backend image under test")
parser.add_argument("--tool-image", help="image that runs the driver and the synthetic gateway (default: --image); "
                                         "pin one image here when comparing two backend images")
parser.add_argument("--label", required=True)
parser.add_argument("--mode", choices=checks.MODES, default="main")
parser.add_argument("--topup", type=int, default=220_000_000, help="target charged file cache in bytes; 0 = natural")
parser.add_argument("--keep", action="store_true", help="leave the stack running for inspection")
parser.add_argument("--cold", action="store_true",
                    help="evict the image's own files from the page cache first, so the backend is charged "
                         "for every page it reads (a container starting on a host that has not cached the image)")
parser.add_argument("--enforce", action="store_true", help="exit 1 when this run breaks any absolute gate")
parser.add_argument("--require-state", choices=checks.STATES,
                    help="the cache state this run has to have measured (measured_state); any other state is a "
                         "gate failure of the run, so a baseline comparison is never made across different states")
args = parser.parse_args()
tool_image = args.tool_image or args.image

# Unprivileged, per-file advice on the image's own read-only files; no global cache drop.
EVICT = (
    "import os\n"
    "n=b=0\n"
    "for root in ('/usr','/app','/lib','/opt','/bin','/sbin','/etc'):\n"
    "    for d,_,files in os.walk(root):\n"
    "        for f in files:\n"
    "            p=os.path.join(d,f)\n"
    "            try:\n"
    "                if os.path.islink(p) or not os.path.isfile(p): continue\n"
    "                fd=os.open(p,os.O_RDONLY)\n"
    "                try:\n"
    "                    os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED); n+=1; b+=os.fstat(fd).st_size\n"
    "                finally: os.close(fd)\n"
    "            except OSError: pass\n"
    "print(n,b)\n"
)

docker = os.environ.get("RESOURCE_GATE_DOCKER") or shutil.which("docker")
if not docker:
    sys.exit("docker executable not found; set RESOURCE_GATE_DOCKER")
base = [docker, *(["--context", CONTEXT] if CONTEXT else [])]
project = f"s0r-{args.label}".lower()
out = EVIDENCE / args.label
out.mkdir(parents=True, exist_ok=True)
for stale in ("kill_request", "kill_done"):
    (out / stale).unlink(missing_ok=True)
env = dict(os.environ)
password = secrets.token_hex(24)
env.update(S0R_DB_PASSWORD=password, S0R_IMAGE=args.image, S0R_TOOL_IMAGE=tool_image, S0R_OUT=str(out))
env.pop("DATABASE_URL", None)  # never inherit a real database
summary = {"label": args.label, "mode": args.mode, "comparison": checks.COMPARISON[args.mode],
           "image": args.image, "tool_image": tool_image, "required_state": args.require_state,
           "topup_target": args.topup, "project": project, "started": time.time(),
           "limits": {"limit": LIMIT, "target": TARGET, "lag_s": LAG_LIMIT}}


def run(*cmd, check=True, timeout=1800, **kw):
    done = subprocess.run([*base, *cmd], env=env, capture_output=True, text=True, check=False,
                          encoding="utf-8", errors="replace", timeout=timeout, **kw)
    if check and done.returncode:
        raise RuntimeError(f"docker {' '.join(cmd[:4])} failed ({done.returncode}): {done.stderr.replace(password, '<redacted>')[-800:]}")
    return done.stdout.strip()


def compose(*cmd, **kw):
    return run("compose", "-p", project, "-f", str(HERE / "compose.yml"), *cmd, **kw)


def cgroup(container, name):
    return run("exec", container, "cat", f"/sys/fs/cgroup/{name}", check=False)


def stat(container):
    rows = dict(line.split() for line in cgroup(container, "memory.stat").splitlines() if line)
    return {k: int(rows.get(k, 0)) for k in ("anon", "file", "kernel", "shmem", "inactive_file", "active_file", "file_dirty")}


def snapshot(container):
    return {"memory.current": int(cgroup(container, "memory.current") or 0), "memory.peak": int(cgroup(container, "memory.peak") or 0),
            "memory.max": cgroup(container, "memory.max"), "memory.swap.max": cgroup(container, "memory.swap.max"),
            "memory.swap.peak": cgroup(container, "memory.swap.peak"), "cpu.max": cgroup(container, "cpu.max"),
            "memory.events": dict(line.split() for line in cgroup(container, "memory.events").splitlines() if line),
            "cpu.stat": dict(line.split() for line in cgroup(container, "cpu.stat").splitlines() if line),
            "memory.stat": stat(container)}


def state(container):
    fields = run("inspect", container, "--format",
                 "{{.State.Status}} {{.State.OOMKilled}} {{.State.ExitCode}} {{.RestartCount}} {{.HostConfig.Memory}} "
                 "{{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}} {{.Image}}").split()
    return dict(zip(("status", "oom_killed", "exit_code", "restart_count", "memory", "memory_swap", "nano_cpus", "image_id"), fields))


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


try:
    engine = run("info", "--format", "{{.OSType}}|{{.CgroupVersion}}|{{.CgroupDriver}}|{{.NCPU}}|{{.MemTotal}}|{{.ServerVersion}}|{{.KernelVersion}}|{{.SwapLimit}}").split("|")
    endpoint = run("context", "inspect", *([CONTEXT] if CONTEXT else []), "--format", "{{.Endpoints.docker.Host}}")
    summary["engine"] = dict(zip(("os", "cgroup", "cgroup_driver", "ncpu", "mem_total", "server", "kernel", "swap_limit"), engine), endpoint=endpoint)
    assert engine[0] == "linux" and engine[1] == "2", f"a Linux engine with cgroup v2 is required, found {engine[:2]}"
    assert endpoint.startswith(("npipe://", "unix://")), "the Docker engine is not local; refusing to run against a remote host"
    # Everything that can change what is measured: the harness code, the stack and the gateway.
    measuring = [*sorted(HERE.glob("*.py")), HERE / "compose.yml", HERE.parent.parent / "postman" / "staging" / "mock_gateway.py"]
    summary["harness_sha256"] = {p.name: sha(p) for p in measuring}
    summary["image_id"] = run("image", "inspect", args.image, "--format", "{{.Id}}")
    summary["tool_image_id"] = run("image", "inspect", tool_image, "--format", "{{.Id}}")

    summary["cold"] = args.cold
    if args.cold:
        evicted = run("run", "--rm", "--network", "none", "--entrypoint", "python", args.image, "-c", EVICT).split()
        summary["cold_evicted"] = {"files": int(evicted[0]), "bytes": int(evicted[1])}
    compose("up", "-d", "--wait", "db", "mock", "backend", timeout=900)
    summary["db_image_id"] = run("image", "inspect", "postgres:17-alpine", "--format", "{{.Id}}")
    backend, db, mock = (compose("ps", "-q", name) for name in ("backend", "db", "mock"))
    summary["container_state_start"] = state(backend)
    summary["ports_published"] = run("ps", "--filter", f"label=com.docker.compose.project={project}", "--format", "{{.Names}}={{.Ports}}")
    time.sleep(8)
    summary["startup"] = snapshot(backend)
    configured = summary["startup"]
    assert configured["memory.max"] == str(LIMIT), configured["memory.max"]
    assert configured["memory.swap.max"] == "0", configured["memory.swap.max"]
    assert configured["cpu.max"] == "100000 100000", configured["cpu.max"]
    if args.topup:
        steps = []
        for _ in range(4):
            missing = args.topup - stat(backend)["file"]
            if missing < 1_048_576:
                break
            name = f"/tmp/s0r-filler-{len(steps)}"
            run("exec", backend, "sh", "-c", f"dd if=/dev/zero of={name} bs=1048576 count={missing // 1_048_576} 2>/dev/null && cat {name} > /dev/null")
            steps.append(missing // 1_048_576)
            time.sleep(2)
        summary["topup_steps_mib"] = steps
    # Which state the run really measured. The top-up protocol assumes the image's pages are
    # charged elsewhere (a warm host). On a host that has not cached the image they are
    # charged to this container at start, the top-up finds nothing to add, and the run is a
    # cold start whatever was requested. Recorded, never used to relax a gate.
    started_file = summary["startup"]["memory.stat"].get("file", 0)
    summary["measured_state"] = ("gate-equivalent" if summary.get("topup_steps_mib")
                                 else "cold" if args.cold or started_file >= 100_000_000 else "natural")
    summary["before_workload"] = snapshot(backend)

    driver_cmd = [*base, "compose", "-p", project, "-f", str(HERE / "compose.yml"), "--profile", "driver",
                  "run", "--rm", "-T", "driver", "python", "/harness/driver.py", args.mode]
    with (out / "driver-stdout.log").open("w", encoding="utf-8") as log:
        proc = subprocess.Popen(driver_cmd, env=env, stdout=log, stderr=subprocess.STDOUT)
        killed = False
        scale = checks.SCALES.get(args.mode)
        deadline = time.time() + max(2700, 3 * scale[0] * scale[1] + 900 if scale else 0)
        while proc.poll() is None:
            if time.time() > deadline:
                proc.kill()
                summary["driver_timeout"] = True
                break
            if args.mode == "recover" and not killed and (out / "kill_request").exists():
                summary["before_kill"] = snapshot(backend)
                run("kill", "--signal", "KILL", backend)
                time.sleep(1)
                summary["killed_state"] = state(backend)
                run("start", backend)
                summary["restarted_state"] = state(backend)
                (out / "kill_done").write_text(str(time.time()))
                killed = True
            time.sleep(0.5)
        summary["driver_exit"] = proc.returncode
    summary["after_workload"] = snapshot(backend)
    summary["container_state_end"] = state(backend)
    summary["docker_stats"] = run("stats", "--no-stream", "--format", "{{.Name}}|{{.MemUsage}}|{{.CPUPerc}}|{{.PIDs}}", backend, db, mock).splitlines()
    summary["db_peak"] = int(cgroup(db, "memory.peak") or 0)
    summary["mock_peak"] = int(cgroup(mock, "memory.peak") or 0)
    logs = subprocess.run([*base, "logs", backend], env=env, capture_output=True, check=False)
    stdout = logs.stdout.decode("utf-8", "replace").replace(password, "<redacted>")
    stderr = logs.stderr.decode("utf-8", "replace").replace(password, "<redacted>")
    (out / "process.jsonl").write_text("\n".join(line for line in stdout.splitlines() if line.startswith("{")) + "\n", encoding="utf-8")
    (out / "backend-stderr.log").write_text(stderr + "\n--- non-sample stdout ---\n" + "\n".join(
        line for line in stdout.splitlines() if not line.startswith("{")), encoding="utf-8")
    summary["password_seen_in_logs"] = password in logs.stdout.decode("utf-8", "replace") + logs.stderr.decode("utf-8", "replace")
except Exception as exc:  # noqa: BLE001 - keep partial evidence and still clean up
    summary["orchestrator_error"] = repr(exc).replace(password, "<redacted>")[:1500]
finally:
    if not args.keep:
        try:
            compose("--profile", "driver", "down", "-v", "--remove-orphans", timeout=300)
            summary["cleanup"] = "project removed"
        except Exception as exc:  # noqa: BLE001 - cleanup failure is recorded, never raised
            summary["cleanup"] = repr(exc)[:300]

# ---- analysis ---------------------------------------------------------------------------------
samples, processes = [], []
path = out / "process.jsonl"
if path.exists():
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if row.get("event") == "observer_ready":
            processes.append({k: row.get(k) for k in ("time", "pid", "max", "swap_max", "cpu_max", "current", "peak")})
        elif row.get("event") == "sample":
            samples.append(row)
driver_file = out / f"driver-{args.mode}.json"
driver = json.loads(driver_file.read_text(encoding="utf-8")) if driver_file.exists() else {}


def window(start, end):
    rows = [s for s in samples if start <= s["time"] <= end]
    if not rows:
        return None
    return {"samples": len(rows), "peak_end": rows[-1].get("peak"), "max_current": max(s.get("current", 0) for s in rows),
            "max_anon": max(s.get("anon", 0) for s in rows), "max_file": max(s.get("file", 0) for s in rows),
            "max_kernel": max(s.get("kernel", 0) for s in rows), "max_rss": max(s.get("VmRSS", 0) for s in rows),
            "max_rss_anon": max(s.get("RssAnon", 0) for s in rows), "max_rss_file": max(s.get("RssFile", 0) for s in rows),
            "max_native_in_use": max((s["native_in_use"] for s in rows if "native_in_use" in s), default=None),
            "max_native_free": max((s["native_free"] for s in rows if "native_free" in s), default=None),
            "max_native_mmapped": max((s["native_mmapped"] for s in rows if "native_mmapped" in s), default=None),
            "max_lag_s": max(s.get("lag_s", 0) for s in rows),
            "cpu_s": round((rows[-1]["cpu_user"] + rows[-1]["cpu_system"]) - (rows[0]["cpu_user"] + rows[0]["cpu_system"]), 3),
            "wall_s": round(rows[-1]["time"] - rows[0]["time"], 3), "sql": rows[-1]["sql"] - rows[0]["sql"]}


if samples:
    top = max(samples, key=lambda s: s.get("current", 0))
    summary["observer"] = {
        "processes": processes, "samples": len(samples), "max_peak": max(s.get("peak", 0) for s in samples),
        "max_current_sample": {k: top.get(k) for k in ("time", "current", "anon", "file", "kernel", "VmRSS", "RssAnon", "RssFile")},
        "max_rss_anon": max(s.get("RssAnon", 0) for s in samples), "max_rss_file": max(s.get("RssFile", 0) for s in samples),
        "max_native_in_use": max((s["native_in_use"] for s in samples if "native_in_use" in s), default=None),
        "max_native_free": max((s["native_free"] for s in samples if "native_free" in s), default=None),
        "max_rss": max(s.get("VmRSS", 0) for s in samples), "max_hwm": max(s.get("VmHWM", 0) for s in samples),
        "max_lag_s": max(s.get("lag_s", 0) for s in samples),
        "lag_over_250ms": sum(s.get("lag_s", 0) > 0.25 for s in samples),
        "max_sample_gap_s": round(max((b["time"] - a["time"] for a, b in pairwise(samples) if a["pid"] == b["pid"]), default=0), 3)}
    summary["phases"] = {p["name"]: {**(window(p["start"], p["end"]) or {}), "error": p["error"]} for p in driver.get("phases", [])}
if driver:
    by_label = {}
    for row in driver.get("requests", []):
        if isinstance(row.get("ms"), (int, float)):
            by_label.setdefault(row["label"], []).append(row)
    summary["requests"] = {label: {"n": len(rows), "max_ms": max(r["ms"] for r in rows),
                                   "median_ms": sorted(r["ms"] for r in rows)[len(rows) // 2],
                                   "max_bytes": max(r["bytes"] for r in rows),
                                   "statuses": sorted({str(r["status"]) for r in rows})} for label, rows in sorted(by_label.items())}
    summary["driver"] = {k: v for k, v in driver.items() if k not in ("requests", "phases")}
summary["gate"] = checks.gate_facts(summary.get("after_workload"), summary.get("container_state_end"),
                                    summary["observer"]["max_lag_s"] if samples else None, driver)
# Every condition must hold for this single run; missing evidence is a failure, never a pass.
summary["gate_failures"] = checks.gate_failures(summary, driver, mode=args.mode, require_state=args.require_state)
summary["finished"] = time.time()
(out / "summary.json").write_text(json.dumps(summary, indent=1), encoding="utf-8")
brief = {k: summary.get(k) for k in ("label", "mode", "comparison", "image_id", "measured_state", "gate", "gate_failures", "orchestrator_error", "cleanup", "driver_exit")}
brief["observer"] = {k: v for k, v in summary.get("observer", {}).items() if k != "processes"}
brief["failures"] = (driver.get("failures") or [])[:12]
print(json.dumps(brief, indent=1))
if args.enforce and summary["gate_failures"]:
    sys.exit(1)
