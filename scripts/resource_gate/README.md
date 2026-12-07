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

# V3 workload (candidate-only): the gate workload unchanged, then Evaluation Contract v2 preview,
# confirmation and scoring, a unit linked to several Ground Truth lines, the contract cohorts of
# Error Analysis / Calibration / Comparison / Summary / Matrix / History, Excel of a v2 evaluation.
python scripts/resource_gate/orchestrate.py --image ocrlab-gate:candidate --label v3-1 --mode v3 --topup 220000000 --enforce

# Adversarial inputs (candidate-only): a 30,000 character document without a repeated code point
# read almost correctly, the largest text-only comparison that is accepted (128 lines, 32,640
# characters) and the ones that are refused.
python scripts/resource_gate/orchestrate.py --image ocrlab-gate:candidate --label adv-1 --mode adversarial --topup 220000000 --enforce

# Report only (see "Known to exceed the target"): every character of a 50,000 character Ground Truth an error.
python scripts/resource_gate/orchestrate.py --image ocrlab-gate:candidate --label mismatch-1 --mode mismatch --topup 220000000

python scripts/resource_gate/compare.py gate-1 cold-1 recover-1 v3-1 adv-1 mismatch-1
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
| Container | really ran with 512,000,000 B, no swap, 1 vCPU |
| Workload | did its job (below), no failed request |

Missing evidence fails the run. The limits and every rule live in `checks.py` and are not
tunable from the command line on purpose.

**The workload has to have done its job.** Memory inside the limit proves nothing when the
work was not done, so the result of every step is checked, by the driver and again on the host:

- an OCR job counts only as `completed` with every unit completed, none failed, and its
  outputs stored; a job that failed, was never created, or was still running when the poll
  window ended fails the run;
- recovery counts only when the backend really was killed and restarted, the job finished on
  a second attempt, every output committed before the kill is still there, and exactly the
  expected outputs exist, once each, with the text of their own cell and pipeline;
- evaluations, the confirmed correspondence, exports and (in `v3`) the v2 scores and cohorts
  must exist; the adversarial inputs must be answered with the numbers known by construction
  (30 edits over 30,000 characters; 128 edits over 32,640 characters; 50,000 edits) or
  refused with 422.

`backend/tests/test_v31_resource_gate_checks.py` hands these rules results that are wrong in
one way each (failed job, lost or repeated checkpoint, no kill, peak one byte above the
target, OOM, lag, missing evidence, other limits) and requires the rejection. It runs with
the ordinary backend tests and needs no Docker.

## Which runs say what

| Mode | Says | Baseline comparison |
|---|---|---|
| `main` | the original gate workload | yes: the baseline can run it |
| `recover` | interrupted-job recovery | absolute gates (one run) |
| `v3` | `main` plus the V3 endpoints | no: the baseline does not have them |
| `adversarial` | BIT-1 / SEC-1 inputs under the limits | no |
| `mismatch` | cost of per-error detail for a fully wrong long text | yes (baseline endpoints only) |

`v3` and `adversarial` are **candidate-only measurements**: they are held to the absolute
gates, and no baseline delta exists for them. They do not replace `main`, which is unchanged.

### Known to exceed the target

`mismatch` stores a 50,000 character Ground Truth of which no character is in the OCR text.
The evaluation keeps one error event per edit and returns them: 150,000 events for three
pipelines, a 38 MB response, about 157 MB of additional anonymous memory and 15–25 s of CPU
in the container. `memory.peak` reaches about 495 MB, above the 409,600,000 B target, **at
baseline `fd5e43c` as well as at the candidate** (no OOM kill, the service stays healthy).
It is an open finding that predates V3, not a pass: the run is reported with its real
verdict and is not enforced in CI until the owner decides how per-error detail of such
inputs is to be bounded.

## Comparing a baseline with a candidate

```bash
# Same harness and one driver/gateway image for both sides; at least three runs per side;
# every run required to be in the state it is compared in.
for n in 1 2 3; do
  python scripts/resource_gate/orchestrate.py --image BASELINE  --tool-image CANDIDATE --label base-g$n --mode main --topup 220000000 --require-state gate-equivalent
  python scripts/resource_gate/orchestrate.py --image CANDIDATE --tool-image CANDIDATE --label cand-g$n --mode main --topup 220000000 --require-state gate-equivalent
done
python scripts/resource_gate/compare.py --baseline=base-g1,base-g2,base-g3 --candidate=cand-g1,cand-g2,cand-g3 --enforce
```

`compare.py` prints a delta of the median peaks only when both sets are the `main` workload,
in one and the same measured cache state, measured by the same harness files and the same
driver/gateway image, with three or more runs per side. Otherwise it prints why not, and
`--enforce` exits 1. A set of cold runs is compared with a set of cold runs (`--cold
--require-state cold` on both sides), never with gate-equivalent runs: a cold container is
charged for the image's own pages, which is a difference of tens of megabytes that has nothing
to do with the code under test. The first container started from a freshly built image is
cold whatever was requested; start one run per image first and leave it out of the sets
(report it), or let `--require-state` reject it.

## Hosted workflow and local gate

`.github/workflows/resource-gate.yml` runs the same harness on a GitHub-hosted runner. It is
a regression check of the candidate alone, on a different kernel, storage driver and page
cache history:

- it has **no baseline arm**, so it says nothing about the 4,096,000 B delta;
- its runs are single measurements per pull request, and absolute peaks on the runner have
  differed from the local engine by several megabytes in both directions;
- a hosted pass is therefore **not** the local G6 verdict and is never reported as one, and a
  local G6 failure is not cleared by a hosted pass.

The release decision uses the local matrix (three matched runs per side and state, plus
recovery, `v3` and adversarial runs of the candidate) with every run reported.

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
  (`gate-equivalent`, `cold` or `natural`) and `compare.py` prints it and groups by it. The gate is not relaxed
  for a cold run: `--enforce` still fails it. CI starts the report-only cold measurement first
  so that the enforced runs measure the state their protocol is defined for.
- **Identical runs differ by 4–6 MB** (per-CPU memcg charge batching, allocator timing). A
  baseline-versus-candidate delta therefore needs at least three runs per side and mode;
  compare medians and report min/max/spread. One run per side cannot resolve the
  4,096,000 B delta limit. Use `--tool-image` to pin one driver/gateway image for both sides.
- **What the peak is made of.** `memory.peak` is what the kernel charged the container:
  anonymous memory, file cache and kernel memory together, and it is the gated number as it
  is; file cache is not subtracted. To explain a peak, each sample also carries the cgroup's
  `anon` / `file` / `kernel` split, the process's `RssAnon` / `RssFile`, and once a second
  glibc's own view of the C heap (`native_in_use`, `native_free`, `native_mmapped`): memory
  the allocator holds free but has not returned shows up as `native_free`.
