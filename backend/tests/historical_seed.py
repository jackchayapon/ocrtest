"""Seed a legacy record at an older supported schema for the browser scenario of Journey E. Test-only.

Run against an explicitly isolated, empty local PostgreSQL ``*_test`` database *before* the test
backend starts: the database is migrated to ``0003_pdf_pages`` only, filled the way that version of
the application stored a confirmed single-ROI test case, and left there. The backend then upgrades it
to head on startup (application lifespan), and the browser scenario
``frontend/tests/scenarios/historical-record.scenario.ts`` checks what a user sees.

    python -m tests.historical_seed      (TEST_DATABASE_URL must name the empty *_test database)
"""

import json
import os
import shutil
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from PIL import Image
from sqlalchemy import MetaData, create_engine, inspect
from sqlalchemy.engine import make_url

from alembic import command
from tests.migration_support import alembic_config

OLD_REVISION = "0003_pdf_pages"
BACKEND = Path(__file__).resolve().parents[1]
STORAGE = BACKEND / ".pytest_e2e" / "uploads"
OUT = BACKEND / ".pytest_e2e" / "scenario" / "historical.json"
SOURCE = BACKEND.parent / "frontend" / "public" / "sample-document.png"
ROI = {"x1": 80, "y1": 225, "x2": 850, "y2": 355}
GROUND_TRUTH = "บริษัท ซีดีจี จำกัด"
RUNS = [  # pipeline_id, name, prediction, cer, flagged as mock by the old application
    ("mint", "Mint", "บริษัท ซีดีจี จำกัด", 0.0, False),
    ("hutch_crop", "Hutch Crop", "บริษัท ซีดีจี จำกัค", 1 / 19, False),
    ("hutch_full", "Hutch Full", "mock output", 1.0, True),
]


def main():
    database_url = os.environ.get("TEST_DATABASE_URL", "")
    url = make_url(database_url)
    if url.host not in {"127.0.0.1", "localhost"} or not url.database.endswith("_test"):
        raise SystemExit("historical_seed requires an explicit local PostgreSQL *_test database")
    engine = create_engine(database_url)
    with engine.begin() as connection:
        if inspect(connection).get_table_names():
            raise SystemExit("historical_seed requires an empty database")
        cfg = alembic_config(connection)
        command.upgrade(cfg, OLD_REVISION)
        tables = MetaData()
        tables.reflect(connection)
        t = tables.tables
        now = datetime.now(timezone.utc)
        document, case = str(uuid4()), str(uuid4())
        key = f"historical-{document}.png"
        STORAGE.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(SOURCE, STORAGE / key)
        with Image.open(SOURCE) as image:
            width, height = image.size
        connection.execute(t["documents"].insert().values(
            id=document, filename="historical-0003.png", mime_type="image/png",
            width=width, height=height, storage_key=key, created_at=now))
        connection.execute(t["test_cases"].insert().values(
            id=case, document_id=document, roi=ROI, ground_truth_raw=GROUND_TRUTH,
            ground_truth_normalized=GROUND_TRUTH, status="confirmed", created_at=now, updated_at=now))
        runs = []
        for pipeline_id, name, prediction, cer, flagged in RUNS:
            run = str(uuid4())
            runs.append({"id": run, "pipeline_id": pipeline_id, "name": name, "prediction": prediction,
                         "cer": cer, "mock": flagged})
            connection.execute(t["pipeline_runs"].insert().values(
                id=run, test_case_id=case, pipeline_id=pipeline_id, pipeline_name=name, status="success",
                raw_text=prediction, final_text=prediction, normalized_text=prediction, confidence=0.9,
                processing_time_ms=120, boxes=[], raw_response={"mode": "mock"} if flagged else {"data": {"text": prediction}},
                is_mock=flagged, roi=ROI, created_at=now))
            connection.execute(t["metrics"].insert().values(
                id=str(uuid4()), pipeline_run_id=run, text_kind="final", cer=cer, wer=cer and 1.0,
                exact_match=cer == 0, created_at=now))
    engine.dispose()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"revision": OLD_REVISION, "document_id": document, "test_case_id": case,
                               "ground_truth": GROUND_TRUTH, "runs": runs}, ensure_ascii=False), encoding="utf-8")
    print(f"seeded {case} at {OLD_REVISION}")


if __name__ == "__main__":
    main()
