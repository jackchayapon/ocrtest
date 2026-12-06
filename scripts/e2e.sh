#!/usr/bin/env bash
# Linux/macOS equivalent of scripts/e2e.ps1: isolated E2E backend (tests.e2e_app) on 8100,
# production Next.js build on 3100, then the full Playwright suite. Extra arguments are
# passed to Playwright. Uses only a local PostgreSQL *_test database and synthetic providers.
set -euo pipefail

: "${TEST_DATABASE_URL:?Set TEST_DATABASE_URL to a local PostgreSQL *_test database first.}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
logs="$root/.runtime"
mkdir -p "$logs"
python="${E2E_PYTHON:-$root/backend/.venv/bin/python}"
export E2E_PYTHON="$python"
export NEXT_PUBLIC_API_BASE_URL="http://127.0.0.1:8100"
export E2E_API_URL="http://127.0.0.1:8100"
export E2E_BASE_URL="http://127.0.0.1:3100"

for port in 8100 3100; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    echo "Test port $port is already occupied." >&2
    exit 1
  fi
done

backend_pid=""
frontend_pid=""
cleanup() {
  for pid in "$frontend_pid" "$backend_pid"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT

wait_for() { # url pid
  local deadline=$((SECONDS + 90))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if ! kill -0 "$2" 2>/dev/null; then
      echo "Test server exited; inspect logs in $logs" >&2
      return 1
    fi
    if curl --silent --fail --max-time 3 --output /dev/null "$1"; then
      return 0
    fi
    sleep 0.5
  done
  echo "Test server not ready: $1" >&2
  return 1
}

(cd "$root/backend" && exec "$python" -m uvicorn tests.e2e_app:app --host 127.0.0.1 --port 8100 --no-access-log) \
  >"$logs/e2e-backend.log" 2>"$logs/e2e-backend-error.log" &
backend_pid=$!
wait_for "http://127.0.0.1:8100/api/health" "$backend_pid"

cd "$root/frontend"
npm run build
node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3100 \
  >"$logs/e2e-frontend.log" 2>"$logs/e2e-frontend-error.log" &
frontend_pid=$!
wait_for "http://127.0.0.1:3100" "$frontend_pid"

npm run test:e2e -- "$@"
