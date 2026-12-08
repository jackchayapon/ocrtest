"""Review branches never deploy through the Vercel Git integration; every other branch, main
included, behaves as before. Both Vercel project roots (repository root and frontend/) carry the
same rule, because which root a project uses is a dashboard setting not visible here."""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
REVIEW_BRANCHES = {"feature/ocrlab-v3-evaluation-and-stability", "feature/ocrlab-v3.2-resource-stability"}


def configs():
    return [json.loads((ROOT / name).read_text(encoding="utf-8")) for name in ("vercel.json", "frontend/vercel.json")]


def test_both_vercel_roots_disable_exactly_the_review_branches():
    first, second = configs()
    assert first == second
    enabled = first["git"]["deploymentEnabled"]
    assert enabled == {branch: False for branch in REVIEW_BRANCHES}
    assert "main" not in enabled and set(first) == {"$schema", "git", "ignoreCommand"}


@pytest.mark.skipif(shutil.which("sh") is None, reason="needs a POSIX shell")
@pytest.mark.parametrize("ref", [*sorted(REVIEW_BRANCHES), "main", "feature/other", "feature/ocrlab-v3.2-resource-stability-x", ""])
def test_ignore_command_skips_only_the_review_branches(ref):
    command = configs()[0]["ignoreCommand"]
    assert not re.search(r"[;&|]\s*(curl|wget|git push|vercel)", command)
    done = subprocess.run(["sh", "-c", command], env={"VERCEL_GIT_COMMIT_REF": ref, "PATH": "/usr/bin:/bin"},
                          capture_output=True, timeout=10, check=False)
    # Vercel: exit 0 = skip the build, 1 = build.
    assert done.returncode == (0 if ref in REVIEW_BRANCHES else 1)
