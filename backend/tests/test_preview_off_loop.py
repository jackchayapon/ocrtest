"""Image and page-preview routes are async; their database lookup must not run on the event loop.

When every pooled connection is held, a lookup on the loop waits for a connection that only the
loop can give back (the holders need it to send their responses), so all requests stop until the
pool timeout. The lookup therefore runs in the threadpool; the response bytes are unchanged."""
import asyncio

import pytest
from sqlalchemy import event

from tests.test_pdf import pdf_fixture

pytestmark = pytest.mark.usefixtures("registered_catalog")


def test_preview_lookups_run_off_the_event_loop(client):
    doc = client.post("/api/documents", files={"file": ("two.pdf", pdf_fixture(), "application/pdf")}).json()
    reference = client.get(f"/api/documents/{doc['id']}/pages/2/image").content
    threads = []

    def statement(*_):
        try:
            asyncio.get_running_loop()
            threads.append("event loop")
        except RuntimeError:
            threads.append("worker")

    engine = client.app.state.database.engine
    event.listen(engine, "before_cursor_execute", statement)
    try:
        page = client.get(f"/api/documents/{doc['id']}/pages/2/image")
        meta = client.get(f"/api/documents/{doc['id']}", params={"page_number": 2})
        whole = client.get(f"/api/documents/{doc['id']}/image")
    finally:
        event.remove(engine, "before_cursor_execute", statement)
    assert [page.status_code, meta.status_code, whole.status_code] == [200, 200, 200]
    assert page.content == reference
    assert meta.json()["page_number"] == 2
    # Every SQL statement of these requests ran in a worker thread, none on the event loop.
    assert threads and set(threads) == {"worker"}, threads


def test_missing_document_is_still_404(client):
    assert client.get("/api/documents/00000000-0000-0000-0000-000000000000/image").status_code == 404
    assert client.get("/api/documents/00000000-0000-0000-0000-000000000000/pages/1/image").status_code == 404
