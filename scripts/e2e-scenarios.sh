#!/usr/bin/env bash
# Browser scenarios that need control of the backend process (frontend/tests/scenarios/*.scenario.ts).
# They are not part of `npm run test:e2e`: a scenario kills the backend on purpose.
#
# Usage: TEST_DATABASE_URL=<local *_test PostgreSQL, empty> E2E_PYTHON=<backend python> \
#        scripts/e2e-scenarios.sh <scenario file> [seed module run before the backend starts]
# Example: scripts/e2e-scenarios.sh tests/scenarios/job-recovery.scenario.ts
#          scripts/e2e-scenarios.sh tests/scenarios/historical-record.scenario.ts tests.historical_seed
#
# The backend runs under a supervisor loop: when a scenario stops the process
# (POST /__scenario__/crash, test-only), the loop starts a new one on the same database, as a
# platform restart would. The OCR upstream stays the test-only fixture of tests/e2e_app.py.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SPEC="${1:?scenario file}"; SEED="${2:-}"
: "${TEST_DATABASE_URL:?set TEST_DATABASE_URL to an empty local PostgreSQL *_test database}"
PY="${E2E_PYTHON:-$ROOT/backend/.venv/bin/python}"
export NEXT_PUBLIC_API_BASE_URL="http://127.0.0.1:8100" E2E_API_URL="http://127.0.0.1:8100" E2E_BASE_URL="http://127.0.0.1:3100"
export E2E_PYTHON="$PY" NEXT_TELEMETRY_DISABLED=1
LOGS="$ROOT/.runtime"; STATE="$ROOT/backend/.pytest_e2e/scenario"
for port in 8100 3100; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "port $port busy" >&2; exit 2; fi
done
mkdir -p "$LOGS"; rm -rf "$STATE"; mkdir -p "$STATE"
: > "$LOGS/scenario-backend.log"
if [ -n "$SEED" ]; then (cd "$ROOT/backend" && "$PY" -m "$SEED") || exit 3; fi

(while [ ! -f "$STATE/stop" ]; do
  (cd "$ROOT/backend" && E2E_SCENARIO_CONTROL=1 exec "$PY" -m uvicorn tests.e2e_app:app --host 127.0.0.1 --port 8100 --no-access-log) >> "$LOGS/scenario-backend.log" 2>&1
  echo "scenario-supervisor: backend exited code=$? at $(date '+%T')" >> "$LOGS/scenario-backend.log"
  sleep 1
done) &
supervisor=$!
frontend=""
cleanup() {
  touch "$STATE/stop"
  [ -n "$frontend" ] && kill "$frontend" 2>/dev/null
  curl -s -m 3 -X POST -o /dev/null http://127.0.0.1:8100/__scenario__/crash
  wait "$supervisor" 2>/dev/null
  [ -n "$frontend" ] && wait "$frontend" 2>/dev/null
}
trap cleanup EXIT
wait_for() { for _ in $(seq 1 240); do curl -s -f -m 3 -o /dev/null "$1" && return 0; sleep 0.5; done; echo "not ready: $1" >&2; return 1; }
wait_for http://127.0.0.1:8100/api/health || exit 4
cd "$ROOT/frontend"
if [ "${E2E_SKIP_BUILD:-0}" != "1" ]; then npm run build || exit 5; fi
node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3100 > "$LOGS/scenario-frontend.log" 2>&1 &
frontend=$!
wait_for http://127.0.0.1:3100 || exit 4
node node_modules/@playwright/test/cli.js test -c playwright.scenarios.config.ts "$SPEC"
