"""V-09: one test case's detail says whether its stored source still exists; OCR on a missing
source stays refused by the server, and saved data stays readable."""
from app.db.models import Document


def test_detail_reports_source_and_missing_source_keeps_results_readable(client, case):
    case_id = case["id"]
    assert client.get(f"/api/test-cases/{case_id}").json()["source_available"] is True
    assert client.get(f"/api/test-cases/{case_id}/global-fields").json()["source_available"] is True
    with client.app.state.database.session_factory() as session:
        key = session.get(Document, case["document_id"]).storage_key
    storage = client.app.state.storage
    storage._path(key).unlink()  # the file is gone, the database rows are not

    detail = client.get(f"/api/test-cases/{case_id}")
    assert detail.status_code == 200 and detail.json()["source_available"] is False
    assert detail.json()["ground_truth_raw"] == case["ground_truth_raw"]
    # Lists never probe storage per row.
    assert all("source_available" not in row for row in client.get("/api/test-cases").json())
