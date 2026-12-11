"""Single source of truth for the Alembic head expected by the test-suite.

The head is pinned on purpose. A new migration must update ``EXPECTED_HEAD`` /
``PREVIOUS_HEAD`` here and add an explicit upgrade-and-preservation test for the new
revision in ``tests/test_migration_head.py``. ``test_pinned_head_is_the_only_script_head``
fails until that is done, so a head change can never pass unnoticed and expectations in
unrelated tests can never go stale one file at a time.
"""
from alembic.config import Config
from alembic.script import ScriptDirectory

from app.core.config import BACKEND_ROOT

EXPECTED_HEAD = "0014_full_image_alignment"
PREVIOUS_HEAD = "0013_external_providers"


def alembic_config(connection=None):
    cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_ROOT / "alembic"))
    if connection is not None:
        cfg.attributes["connection"] = connection
    return cfg


def script_directory():
    return ScriptDirectory.from_config(alembic_config())
