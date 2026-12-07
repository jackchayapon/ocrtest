# Resource gate

Runs the backend image inside the limits it is deployed with — **512,000,000 B memory, no
swap, 1 vCPU** — drives a fixed synthetic workload through it, and reads the kernel's own
accounting (`memory.peak`, `memory.events`) afterwards.

Nothing here touches production: the database is a throwaway PostgreSQL container, OCR
responses come from `postman/staging/mock_gateway.py`, the network is internal, no port is
published, and only the compose project created by a run is removed when it ends.

## Requirements

A local Linux Docker engine with cgroup v2 (Docker Desktop on Windows/macOS, or Linux) and
Python 3.12 on the host. The orchestrator uses the standard library only and refuses to run
against a remote engine.

## Run

```bash
docker build -t ocrlab-gate:candidate backend

# Gate workload: 80 fields x 3 pipelines as one OCR job, PDF, GT, evaluation, full-image
# alignment, History/Comparison reads, Excel and Dataset export.
python scripts/resource_gate/orchestrate.py --image ocrlab-gate:candidate --label gate-1 --mode main --topup 220000000 --enforce

# Recovery: the backend is SIGKILLed after 30 committed units and restarted.
python scripts/resource_gate/orchestrate.py --image ocrlab-gate:candidate --label recover-1 --mode recover --topup 220000000 --enforce

# Cold start: the image's own files are evicted from the page cache first.
python scripts/resource_gate/orchestrate.py --image ocrlab-gate:candidate --label cold-1 --mode main --topup 0 --cold

python scripts/resource_gate/compare.py gate-1 cold-1 recover-1
```

Evidence for each run is written to `.runtime/resource-gate/<label>/` (`summary.json`,
50 ms samples in `process.jsonl`, driver result, backend stderr). `RESOURCE_GATE_OUT`,
`RESOURCE_GATE_DOCKER` and `RESOURCE_GATE_DOCKER_CONTEXT` override the defaults.

## What a run must satisfy

`--enforce` exits 1 unless **this single run** meets every absolute gate:

| Gate | Limit |
|---|---|
| `memory.peak` | ≤ 409,600,000 B |
| `oom`, `oom_kill`, `memory.events max` | 0 |
| Event-loop lag | ≤ 1 s |
| Workload | every unit completed, no driver failure |

Missing evidence fails the run. The limits live in `orchestrate.py` and are not tunable
from the command line on purpose.

## Reading the numbers

- **`--topup 220000000`** is the historical release protocol: file cache charged to the
  container is topped up to 220 MB before the workload, because on a warm host the image's
  pages are already charged elsewhere and the container would otherwise look ~220 MB lighter
  than a freshly started one.
- **`--cold`** measures that fresh start directly, and also charges the container for modules
  it first loads *during* the workload. At baseline `fd5e43c` this mode peaked about 13 MB
  higher than the top-up protocol and exceeded the 409.6 MB target in two of three runs, with
  no OOM. Whether cold start becomes an enforced gate is an open owner decision, so CI reports
  it without enforcing it.
- **A run can be cold without `--cold`.** The first container started after the image was
  built, or after the host dropped its page cache, is charged for the image's pages at start;
  the top-up then has nothing to add. At candidate `565197b` such a run peaked at
  417,984,512 B and failed the target under `--enforce`, while the three runs after it passed
  at 396.7–398.6 MB. Every summary records the state it really measured as `measured_state`
  (`gate-equivalent`, `cold` or `natural`) and `compare.py` prints it. The gate is not relaxed
  for a cold run: `--enforce` still fails it. CI starts the report-only cold measurement first
  so that the enforced runs measure the state their protocol is defined for.
- **Identical runs differ by 4–6 MB** (per-CPU memcg charge batching, allocator timing). A
  baseline-versus-candidate delta therefore needs at least three runs per side and mode;
  compare medians and report min/max/spread. One run per side cannot resolve the
  4,096,000 B delta limit. Use `--tool-image` to pin one driver/gateway image for both sides.
