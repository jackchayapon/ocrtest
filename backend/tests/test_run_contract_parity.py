"""The frontend copies MatrixService.run_contract (frontend/lib/evaluation-contract.ts) to put each
run in the dashboard's Evaluation Contract cohort. Both sides are tested on the same case table
(fixtures/run_contract_cases.json); frontend/tests/run-contract-parity.spec.ts runs the client copy."""
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services.matrix_service import MatrixService

CASES = json.loads((Path(__file__).parent / "fixtures" / "run_contract_cases.json").read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_run_contract_matches_the_shared_table(case):
    test_case = SimpleNamespace(**case["test"])
    run = SimpleNamespace(document_evaluation=case["run"]["document_evaluation"],
                          fields=[SimpleNamespace(**f) for f in case["run"]["fields"]])
    assert MatrixService.run_contract(test_case, run) == case["expected"]
