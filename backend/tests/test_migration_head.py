"""Migration head contract: one linear history, an explicit previous-head -> head upgrade
that preserves existing records, a fresh database that reaches head, and no model drift."""
import os
from datetime import datetime, timezone
from uuid import uuid4

import pytest
from sqlalchemy import MetaData, Table, create_engine, inspect, select, text
from sqlalchemy.engine import make_url

from alembic import command
from app.db.models import Base
from tests.migration_support import EXPECTED_HEAD, PREVIOUS_HEAD, alembic_config, script_directory

POSTGRES = pytest.mark.skipif(not os.environ.get("TEST_DATABASE_URL"), reason="local PostgreSQL required")


def version(connection):
    return connection.execute(text("SELECT version_num FROM alembic_version")).scalar_one()


def columns(connection, table):
    return {c["name"]: c for c in inspect(connection).get_columns(table)}


def test_pinned_head_is_the_only_script_head():
    scripts = script_directory()
    assert scripts.get_heads() == [EXPECTED_HEAD], (
        "Migration head changed: update tests/migration_support.py and add an explicit "
        "upgrade/preservation test for the new revision")
    assert scripts.get_revision(EXPECTED_HEAD).down_revision == PREVIOUS_HEAD
    history = list(scripts.walk_revisions("base", "heads"))
    assert len(history) == len({r.revision for r in history}) == 14
    assert [r.revision for r in history if r.down_revision is None] == ["0001_benchmark_schema"]
    # Linear: every revision has exactly one parent and is the parent of at most one child.
    assert all(isinstance(r.down_revision, str) for r in history[:-1])
    assert len({r.down_revision for r in history}) == len(history)
    assert all(not r.is_branch_point and not r.is_merge_point for r in history)


def test_models_declare_the_column_added_by_head():
    column = Base.metadata.tables["test_cases"].c.full_image_alignment
    assert column.nullable and column.default is None and column.server_default is None


def exercise_previous_head_to_head(connection, cfg, *, postgres):
    command.upgrade(cfg, PREVIOUS_HEAD)
    assert version(connection) == PREVIOUS_HEAD
    assert "full_image_alignment" not in columns(connection, "test_cases")
    tables = MetaData()
    tables.reflect(connection)
    stamp = datetime.now(timezone.utc)
    document, case, run = str(uuid4()), str(uuid4()), str(uuid4())
    connection.execute(tables.tables["documents"].insert().values(
        id=document, filename="preserved.png", mime_type="image/png", width=300, height=200,
        storage_key=document, created_at=stamp))
    connection.execute(tables.tables["test_cases"].insert().values(
        id=case, document_id=document, workflow="global", ground_truth_raw="preserved ground truth",
        status="confirmed", created_at=stamp, updated_at=stamp))
    connection.execute(tables.tables["pipeline_runs"].insert().values(
        id=run, test_case_id=case, pipeline_id="synthetic", pipeline_name="Synthetic", status="success",
        final_text="preserved prediction", boxes=[], archived=False, created_at=stamp,
        document_evaluation={"cer": 0.25, "mode": "whole_document"}))

    command.upgrade(cfg, "head")
    assert version(connection) == EXPECTED_HEAD
    added = columns(connection, "test_cases")["full_image_alignment"]
    assert added["nullable"] is True
    if postgres:
        assert added["type"].__class__.__name__ == "JSONB"
    cases = Table("test_cases", MetaData(), autoload_with=connection)
    row = connection.execute(select(cases).where(cases.c.id == case)).one()
    assert (row.ground_truth_raw, row.status, row.workflow) == ("preserved ground truth", "confirmed", "global")
    assert row.full_image_alignment is None  # additive: existing rows are not rewritten
    runs = Table("pipeline_runs", MetaData(), autoload_with=connection)
    saved = connection.execute(select(runs).where(runs.c.id == run)).one()
    assert saved.final_text == "preserved prediction"
    assert saved.document_evaluation == {"cer": 0.25, "mode": "whole_document"}
    alignment = {run: {"fixed_gt": True, "prediction": "ก ข", "ground_truth_raw": "ก ค"}}
    connection.execute(cases.update().where(cases.c.id == case).values(full_image_alignment=alignment))
    assert connection.execute(select(cases.c.full_image_alignment).where(cases.c.id == case)).scalar_one() == alignment

    command.downgrade(cfg, PREVIOUS_HEAD)
    assert version(connection) == PREVIOUS_HEAD
    assert "full_image_alignment" not in columns(connection, "test_cases")
    old = Table("test_cases", MetaData(), autoload_with=connection)
    assert connection.execute(select(old.c.ground_truth_raw).where(old.c.id == case)).scalar_one() == "preserved ground truth"
    command.upgrade(cfg, "head")
    assert version(connection) == EXPECTED_HEAD
    again = Table("test_cases", MetaData(), autoload_with=connection)
    assert connection.execute(select(again.c.full_image_alignment).where(again.c.id == case)).scalar_one() is None
    assert connection.execute(select(text("count(*)")).select_from(again)).scalar_one() == 1


def test_previous_head_to_head_preserves_records_sqlite(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'head.db').as_posix()}")
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql("PRAGMA foreign_keys=ON")
            exercise_previous_head_to_head(connection, alembic_config(connection), postgres=False)
    finally:
        engine.dispose()


def test_fresh_sqlite_database_reaches_head_with_model_tables(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'fresh.db').as_posix()}")
    try:
        with engine.begin() as connection:
            command.upgrade(alembic_config(connection), "head")
            assert version(connection) == EXPECTED_HEAD
            present = set(inspect(connection).get_table_names())
            assert set(Base.metadata.tables) <= present
            for name, table in Base.metadata.tables.items():
                assert {c.name for c in table.columns} <= set(columns(connection, name)), name
    finally:
        engine.dispose()


@pytest.fixture
def postgres_schema():
    url = make_url(os.environ["TEST_DATABASE_URL"])
    assert url.host in {"127.0.0.1", "localhost"} and url.database.endswith("_test")
    engine = create_engine(url)
    schema = "head_" + uuid4().hex
    with engine.begin() as connection:
        connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
    try:
        yield engine, schema
    finally:
        with engine.begin() as connection:
            connection.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
        engine.dispose()


def check_no_drift(connection, cfg, schema):
    previous = connection.dialect.default_schema_name
    connection.dialect.default_schema_name = schema
    try:
        command.check(cfg)  # raises when models and the migrated schema differ
    finally:
        connection.dialect.default_schema_name = previous


@POSTGRES
def test_previous_head_to_head_preserves_records_postgresql(postgres_schema):
    engine, schema = postgres_schema
    with engine.begin() as connection:
        connection.exec_driver_sql(f"SET search_path TO {schema}")
        cfg = alembic_config(connection)
        exercise_previous_head_to_head(connection, cfg, postgres=True)
        check_no_drift(connection, cfg, schema)


@POSTGRES
def test_fresh_postgresql_database_reaches_head_without_drift(postgres_schema):
    engine, schema = postgres_schema
    with engine.begin() as connection:
        connection.exec_driver_sql(f"SET search_path TO {schema}")
        cfg = alembic_config(connection)
        command.upgrade(cfg, "head")
        assert version(connection) == EXPECTED_HEAD
        present = set(inspect(connection).get_table_names(schema=schema))
        assert set(Base.metadata.tables) <= present
        check_no_drift(connection, cfg, schema)
        # The drift check is not vacuous: it must fail when the schema lags the models.
        connection.exec_driver_sql("ALTER TABLE test_cases DROP COLUMN full_image_alignment")
        with pytest.raises(Exception, match="(?i)new upgrade operations|full_image_alignment"):
            check_no_drift(connection, cfg, schema)
