#!/bin/sh
# Read-only smoke check of a running OCRLab stack through the reverse proxy.
#   sh deploy/scripts/verify.sh [base_url]      (default http://127.0.0.1:8080)
# It only sends GET requests: it creates, changes and deletes nothing.
set -u
base="${1:-http://127.0.0.1:8080}"
fail=0

check() { # name path expected_status [content_type_prefix]
  out=$(curl -sS -o /dev/null -w '%{http_code} %{content_type} %{time_total}' "$base$2" 2>&1) || out="000 - -"
  code=${out%% *}; rest=${out#* }; type=${rest% *}; secs=${rest##* }
  if [ "$code" = "$3" ] && { [ -z "${4:-}" ] || case "$type" in "$4"*) true;; *) false;; esac; }; then
    printf 'OK    %-22s %s %ss\n' "$1" "$code" "$secs"
  else
    printf 'FAIL  %-22s got %s %s (expected %s %s)\n' "$1" "$code" "$type" "$3" "${4:-}"; fail=1
  fi
}

check "proxy health" /healthz 200 application/json
check "api health" /api/health 200 application/json
check "upload config" /api/upload-config 200 application/json
check "pipelines" /api/pipelines 200 application/json
check "history" "/api/history?compact=true&latest=true&limit=5&offset=0&view=summary" 200 application/json
check "home page" / 200 text/html
check "pipeline settings" /settings/pipelines 200 text/html
check "history page" /history 200 text/html
check "matrix page" /matrix 200 text/html
check "unknown api" /api/does-not-exist 404

# The browser bundle must call the same origin, not a hosted backend or localhost.
page=$(curl -sS "$base/" 2>/dev/null)
for chunk in $(printf '%s' "$page" | grep -o '/_next/static/[^"]*\.js' | sort -u); do
  if curl -sS "$base$chunk" | grep -q -e 'localhost:8000' -e 'railway\.app' -e 'vercel\.app'; then
    echo "FAIL  bundle $chunk still names an external API host"; fail=1
  fi
done

if [ $fail = 0 ]; then echo "All checks passed for $base"; else echo "Some checks failed for $base"; fi
exit $fail
