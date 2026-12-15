#!/bin/sh
# Read-only smoke check of a running OCRLab stack through the reverse proxy.
#   sh deploy/scripts/verify.sh [app_url]      (default http://127.0.0.1:8080/iocrapp)
# app_url is the app's address including its context root, e.g. http://127.0.0.1:18080/iocrapp
# (an app_url without a path checks a stack served at the domain root).
# It only sends GET requests: it creates, changes and deletes nothing.
set -u
base="${1:-http://127.0.0.1:8080/iocrapp}"
base="${base%/}"
origin=$(printf '%s' "$base" | sed -E 's#^([a-z]+://[^/]+).*#\1#')
root="${base#"$origin"}"
fail=0

check() { # name url expected_status [content_type_prefix]
  out=$(curl -sS -o /dev/null -w '%{http_code} %{content_type} %{time_total}' "$2" 2>&1) || out="000 - -"
  code=${out%% *}; rest=${out#* }; type=${rest% *}; secs=${rest##* }
  if [ "$code" = "$3" ] && { [ -z "${4:-}" ] || case "$type" in "$4"*) true;; *) false;; esac; }; then
    printf 'OK    %-22s %s %ss\n' "$1" "$code" "$secs"
  else
    printf 'FAIL  %-22s got %s %s (expected %s %s)\n' "$1" "$code" "$type" "$3" "${4:-}"; fail=1
  fi
}

check "proxy health" "$origin/healthz" 200 application/json
check "api health" "$base/api/health" 200 application/json
check "upload config" "$base/api/upload-config" 200 application/json
check "pipelines" "$base/api/pipelines" 200 application/json
check "history" "$base/api/history?compact=true&latest=true&limit=5&offset=0&view=summary" 200 application/json
check "home page" "$base" 200 text/html
check "pipeline settings" "$base/settings/pipelines" 200 text/html
check "history page" "$base/history" 200 text/html
check "matrix page" "$base/matrix" 200 text/html
check "unknown api" "$base/api/does-not-exist" 404
if [ -n "$root" ]; then
  check "root redirect" "$origin/" 302
  check "root api closed" "$origin/api/health" 404
fi

# The browser bundle must call the same origin, not a hosted backend or localhost.
page=$(curl -sS "$base" 2>/dev/null)
chunk=""
for chunk in $(printf '%s' "$page" | grep -o "$root/_next/static/[^\"]*\.js" | sort -u); do
  if curl -sS "$origin$chunk" | grep -q -e 'localhost:8000' -e 'railway\.app' -e 'vercel\.app'; then
    echo "FAIL  bundle $chunk still names an external API host"; fail=1
  fi
done
[ -n "$chunk" ] || { echo "FAIL  no $root/_next/static script found in the home page"; fail=1; }

if [ $fail = 0 ]; then echo "All checks passed for $base"; else echo "Some checks failed for $base"; fi
exit $fail
