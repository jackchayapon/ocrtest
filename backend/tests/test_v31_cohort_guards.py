"""Guards for the readers of the Evaluation Contract cohort (review finding ARC-11).

The reviewer changed six places so that they ignore the cohort or the confirmed correspondence
(mutations M8, M9, M10, M12, M18, M25) and no test noticed: the behaviour was right, but only the
summary and calibration endpoints were pinned. One document, one pipeline, one result scored under
Evaluation Contract v2 (the MET-2 layout: 6 edits over 11 Ground Truth characters, hand-counted in
test_v31_evaluation_v2_api). Read as v1, that result must be absent everywhere and reported as
left out; read as v2, it must be there with 6 / 11.
"""
from io import BytesIO

import pytest
from openpyxl import load_workbook

from tests.test_v31_evaluation_v2_api import a06_case, evaluate

CER = 6 / 11


@pytest.fixture
def v2_result(client, registered_catalog, document, settings):
    root, run_id, _, _ = a06_case(client, document, settings)
    run = evaluate(client, root, run_id)
    assert (run["document_evaluation"]["character_edits"], run["document_evaluation"]["gt_characters"]) == (6, 11)
    return root, run


def of(rows, pipeline_id):
    return next(row for row in rows if row["pipeline_id"] == pipeline_id)


def test_error_analysis_reads_one_cohort(client, v2_result):
    """M8: the events of a v2 result are not in the v1 cohort, and the v1 answer says one is left out."""
    v1 = client.get("/api/analytics/errors", params=dict(contract_version=1)).json()
    assert (v1["contract_version"], v1["total"], v1["items"], v1["other_contract_results"]) == (1, 0, [], 1)
    v2 = client.get("/api/analytics/errors", params=dict(contract_version=2)).json()
    assert (v2["contract_version"], v2["other_contract_results"]) == (2, 0)
    assert sum(item["count"] for item in v2["items"]) == 6  # three deletions and three insertions


def test_comparison_reads_one_cohort(client, v2_result):
    """M9: the decision view has no scored document for the pipeline in the v1 cohort."""
    _, run = v2_result
    v1 = client.get("/api/analytics/comparison", params=dict(contract_version=1)).json()
    cell = of(v1["overall"]["cells"], run["pipeline_id"])
    assert (v1["contract_version"], cell["documents"], cell["cer"]) == (1, 0, None)
    assert v1["actions"]["hardest"] == []
    v2 = client.get("/api/analytics/comparison", params=dict(contract_version=2)).json()
    cell = of(v2["overall"]["cells"], run["pipeline_id"])
    assert (v2["contract_version"], cell["documents"]) == (2, 1) and cell["cer"] == pytest.approx(CER)
    assert len(v2["actions"]["hardest"]) == 1


def test_matrix_rows_read_one_cohort(client, v2_result):
    """M10: the run is counted as a run in both cohorts, as an evaluated run only in its own."""
    _, run = v2_result
    v1 = of(client.get("/api/matrix", params=dict(contract_version=1)).json(), run["pipeline_id"])
    assert (v1["successful_runs"], v1["evaluated_runs"], v1["cer"], v1["exact_match_rate"]) == (1, 0, None, None)
    v2 = of(client.get("/api/matrix", params=dict(contract_version=2)).json(), run["pipeline_id"])
    assert (v2["successful_runs"], v2["evaluated_runs"], v2["exact_match_rate"]) == (1, 1, 0.0)
    assert v2["cer"] == pytest.approx(CER)


@pytest.mark.parametrize("endpoint", ["/api/analytics/document-types", "/api/analytics/categories"])
def test_groups_read_the_requested_cohort(client, v2_result, endpoint):
    """M12: document-type and category groups take the cohort of the request, not of the last one."""
    _, run = v2_result
    # Another cohort is read first on purpose: a service that kept the previous cohort, or always
    # the default one, answers the second request wrongly.
    for first, second in ((2, 1), (1, 2)):
        client.get(endpoint, params=dict(contract_version=first))
        groups = client.get(endpoint, params=dict(contract_version=second)).json()
        assert {group["contract_version"] for group in groups} == {second}
        evaluated = sum(group["evaluated_results"] for group in groups)
        left_out = sum(group["other_contract_results"] for group in groups)
        if endpoint.endswith("document-types"):  # the fixture document has no type: the "unassigned" group
            assert (evaluated, left_out) == ((0, 1) if second == 1 else (1, 0))
            group = next(g for g in groups if g["code"] == "unassigned")
            row = of(group["pipelines"], run["pipeline_id"])
            assert row["evaluated_runs"] == (0 if second == 1 else 1)
            assert row["cer"] == (None if second == 1 else pytest.approx(CER))
        else:  # the fixture test case has no category: no group may pick the result up
            assert (evaluated, left_out) == (0, 0)


def test_field_route_applies_the_confirmed_correspondence(client, v2_result):
    """M18: /runs/{id}/fields details a Field exactly as the test case does, correspondence included."""
    root, run = v2_result
    scored = client.post(root + "/evaluate", json=dict(mode="auto", global_field_ids=[run["fields"][0]["global_field_id"]]))
    assert scored.status_code == 200, scored.text
    detail = next(r for r in client.get(root).json()["runs"] if r["id"] == run["id"])["fields"][0]["evaluation"]
    assert detail is not None and detail["alignment_applied"] is True
    assert (detail["character_edits"], detail["gt_characters"]) == (6, 11)
    route = client.get(root + f"/runs/{run['id']}/fields")
    assert route.status_code == 200, route.text
    evaluation = route.json()[0]["evaluation"]
    assert (evaluation["character_edits"], evaluation["gt_characters"], evaluation["alignment_applied"]) == (6, 11, True)
    # Without the correspondence the raw OCR text equals the Ground Truth line for line: 0 edits.
    assert sorted(e["error_type"] for e in evaluation["events"] if e["error_level"] == "char") == ["deletion"] * 3 + ["insertion"] * 3
    assert evaluation == detail


def test_excel_names_the_contract_of_every_row(client, registered_catalog, document, settings):
    """M25: the contract column is the contract of that row's score, v1 and v2 side by side."""
    root, run_id, _, _ = a06_case(client, document, settings)
    run = evaluate(client, root, run_id)
    other = client.post(root + "/run", json={"pipelines": ["hutch_crop"]})
    assert other.status_code == 200, other.text
    scored = client.post(root + "/evaluate", json=dict(mode="whole_document"))
    assert scored.status_code == 200, scored.text
    runs = {r["pipeline_id"]: r for r in scored.json()["runs"]}
    assert runs["mint"]["document_evaluation"]["contract_version"] == 2
    assert runs["hutch_crop"]["document_evaluation"].get("contract_version", 1) == 1  # no correspondence confirmed: v1
    excel = client.post(root + "/evaluation-excel", json=dict(
        mode="whole_document", pipeline_ids=["mint", "hutch_crop"], run_ids=[runs["mint"]["id"], runs["hutch_crop"]["id"]],
        revision=client.get(root).json()["updated_at"]))
    assert excel.status_code == 200, excel.text
    rows = list(load_workbook(BytesIO(excel.content)).worksheets[0].iter_rows(values_only=True))
    header = next(i for i, row in enumerate(rows) if row[0] == "Pipeline" and "Evaluation Contract" in row)
    column = rows[header].index("Evaluation Contract")
    contracts = [rows[header + 1][column], rows[header + 2][column]]
    assert sorted(contracts) == ["v1", "v2"]
    assert run["document_evaluation"]["contract_version"] == 2
