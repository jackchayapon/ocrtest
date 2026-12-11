"""Test-only ASGI entry point: real app/adapters with intercepted upstream HTTP.

Requires an explicitly isolated local database. Not copied into production images.
"""
import asyncio
import hashlib
import json
import os
from contextlib import asynccontextmanager
from email.parser import BytesParser
from email.policy import default
from pathlib import Path
from types import SimpleNamespace

import httpx
from sqlalchemy.engine import make_url

from app.core.config import Settings
from app.integrations.model_gateway import ModelGatewayClient
from app.main import create_app
from tests.journey_fixture import upstream as journey_upstream
from tests.upstream_fixture import response

database_url = os.environ.get("TEST_DATABASE_URL", "")
url = make_url(database_url)
if url.host not in {"127.0.0.1", "localhost"} or not url.database.endswith("_test"):
    raise RuntimeError("E2E requires an explicit local PostgreSQL *_test database")

# The journey page (tests/journey_fixture.py) gets the answer of a detector with a known
# behaviour; every other image gets the fixed answer the rest of the suite relies on.
SCENARIO_CONTROL = os.environ.get("E2E_SCENARIO_CONTROL") == "1"
SCENARIO_DIR = Path(__file__).resolve().parents[1] / ".pytest_e2e" / "scenario"


async def upstream(request):
    if SCENARIO_CONTROL:
        # Browser scenarios (frontend/tests/scenarios) steer the test-only upstream through a file,
        # so the plan survives the backend process being killed and started again.
        plan_file = SCENARIO_DIR / "plan.json"
        plan = json.loads(plan_file.read_text(encoding="utf-8")) if plan_file.exists() else {}
        params = dict(request.url.params)
        message = BytesParser(policy=default).parsebytes(
            b"Content-Type: " + request.headers.get("content-type", "").encode() + b"\r\n\r\n" + request.content)
        images = [hashlib.sha256(part.get_payload(decode=True)).hexdigest() for part in message.iter_parts()
                  if part.get_param("name", header="content-disposition") in ("image", "images")]
        with (SCENARIO_DIR / "requests.jsonl").open("a", encoding="utf-8") as log:
            log.write(json.dumps({"pid": os.getpid(), "path": request.url.path, "params": params,
                                  "images": images}) + "\n")
        await asyncio.sleep(float(plan.get("delay_seconds", 0)))
        if plan.get("fail_rec_model") and params.get("rec_model") == plan["fail_rec_model"]:
            return httpx.Response(422, json={"error": {"code": "INVALID_INPUT", "message": "scenario failure"}})
    return journey_upstream(request) or response(request)


ModelGatewayClient._client = lambda self, timeout=None: httpx.AsyncClient(
    transport=httpx.MockTransport(upstream),
    timeout=timeout or 10,
)
app = create_app(Settings(
    _env_file=None, database_url=database_url,
    model_gateway_base_url="https://test-upstream.invalid",
    model_gateway_api_key="test-only-credential",
    storage_path=Path(__file__).resolve().parents[1] / ".pytest_e2e" / "uploads",
    cors_origins="http://127.0.0.1:3100,http://localhost:3100",
    pdf_render_dpi=200,  # Explicit legacy-coordinate profile; pages remain <=2 MP.
))

# Browser regressions explicitly provision current-schema dynamic definitions.
# Production startup deliberately has no built-in PipelineConfig rows.
original_lifespan = app.router.lifespan_context


@asynccontextmanager
async def catalog_lifespan(application):
    from tests.catalog_fixture import register_catalog
    async with original_lifespan(application):
        register_catalog(SimpleNamespace(app=application))
        yield


app.router.lifespan_context = catalog_lifespan

if SCENARIO_CONTROL:
    @app.post("/__scenario__/crash", include_in_schema=False)
    async def crash():
        """Stop this process at once, as a killed container would: no shutdown, no lease release."""
        asyncio.get_running_loop().call_later(0.05, os._exit, 137)
        return {"pid": os.getpid()}

    @app.get("/__scenario__/process", include_in_schema=False)
    async def process():
        return {"pid": os.getpid()}
