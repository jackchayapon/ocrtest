#!/bin/sh
# Network latency from this server to PostgreSQL (DATABASE_URL: Neon today, or a database on this
# host after the planned move) and to the OCR Model Gateway, measured from
# inside the backend container (same network path, same DATABASE_URL / MODEL_GATEWAY_BASE_URL as
# the application). Run from the repository root on the server:
#   sh deploy/scripts/measure-latency.sh [samples]      (default 20)
# Read-only: the database only receives SELECT 1; the Gateway only receives an unauthenticated GET
# of its base URL (no API key, no image, no OCR work). Secrets and host names are never printed.
set -eu
samples="${1:-20}"
compose="docker compose -f docker-compose.prod.yml"
$compose run --rm --no-deps -T -e SAMPLES="$samples" backend python - <<'PY'
import os, socket, ssl, statistics, time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from urllib.error import HTTPError

import psycopg
from app.core.config import Settings

n = int(os.environ["SAMPLES"])
settings = Settings()


def summary(name, values):
    values = sorted(v * 1000 for v in values)
    p95 = values[min(len(values) - 1, round(0.95 * (len(values) - 1)))]
    print(f"  {name:34s} min {values[0]:7.1f}  median {statistics.median(values):7.1f}  p95 {p95:7.1f} ms")
    return statistics.median(values)


print("PostgreSQL (DATABASE_URL; host hidden)")
url = settings.sqlalchemy_url.replace("postgresql+psycopg://", "postgresql://", 1)
connects = []
for _ in range(min(n, 5)):
    t = time.perf_counter()
    with psycopg.connect(url, connect_timeout=10):
        connects.append(time.perf_counter() - t)
summary("new connection (TCP+TLS+auth)", connects)
with psycopg.connect(url, connect_timeout=10, autocommit=True) as conn:
    conn.execute("SELECT 1")
    one = []
    for _ in range(n):
        t = time.perf_counter(); conn.execute("SELECT 1").fetchone(); one.append(time.perf_counter() - t)
    rtt = summary("round trip (SELECT 1)", one)
with psycopg.connect(url, connect_timeout=10) as conn:
    tx = []
    for _ in range(n):
        t = time.perf_counter(); conn.execute("SELECT 1").fetchone(); conn.commit(); tx.append(time.perf_counter() - t)
    summary("transaction (BEGIN+SELECT+COMMIT)", tx)
# The OCR job makes about RT_PER_UNIT database round trips per Field x Pipeline unit
# (docs/server/PERFORMANCE_BENCHMARK.md); on the same host this is negligible.
RT_PER_UNIT = 9
for units in (400, 1200):  # 80x5 default, 240x5 ceiling
    print(f"  database wait added to a {units}-unit job: ~{units * RT_PER_UNIT * rtt / 1000:.0f} s")

print("\nOCR Model Gateway (MODEL_GATEWAY_BASE_URL; host hidden)")
base = settings.model_gateway_base_url
parts = urlsplit(base)
port = parts.port or (443 if parts.scheme == "https" else 80)
tcp, tls = [], []
for _ in range(min(n, 10)):
    t = time.perf_counter()
    with socket.create_connection((parts.hostname, port), timeout=10) as sock:
        tcp.append(time.perf_counter() - t)
        if parts.scheme == "https":
            t = time.perf_counter()
            with ssl.create_default_context().wrap_socket(sock, server_hostname=parts.hostname):
                tls.append(time.perf_counter() - t)
summary("TCP connect", tcp)
if tls:
    summary("TLS handshake", tls)
first, codes = [], set()
for _ in range(min(n, 5)):
    t = time.perf_counter()
    try:
        with urlopen(Request(base, method="GET"), timeout=15) as response:  # no API key is sent
            response.read(1); codes.add(response.status)
    except HTTPError as error:
        codes.add(error.code)
    except OSError as error:
        codes.add(type(error).__name__)
    first.append(time.perf_counter() - t)
summary("HTTP GET base URL (no credentials)", first)
print(f"  HTTP status seen: {sorted(map(str, codes))} (any status proves reachability; no OCR was requested)")
PY
