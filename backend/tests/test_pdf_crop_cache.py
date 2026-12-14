"""Field crops of a PDF page reuse the page preview cache: same bytes, one render per page."""
import pytest

from app.services.pdf_service import PdfService
from tests.test_pdf import pdf_fixture

pytestmark = pytest.mark.usefixtures("registered_catalog")


def test_pdf_crops_render_each_page_once_and_return_the_same_bytes(client, monkeypatch):
    doc = client.post("/api/documents", files={"file": ("two.pdf", pdf_fixture(), "application/pdf")}).json()
    rois = [dict(x1=10, y1=10, x2=110, y2=60), dict(x1=50, y1=100, x2=300, y2=200), dict(x1=0, y1=0, x2=360, y2=480)]

    def crops():
        return [client.get(f"/api/documents/{doc['id']}/crop", params={**roi, "page_number": 2}) for roi in rois]

    # Reference: every crop rendered from scratch (no cache file yet, cache reads disabled).
    monkeypatch.setattr("pathlib.Path.read_bytes", lambda self: (_ for _ in ()).throw(FileNotFoundError()))
    reference = [r.content for r in crops()]
    monkeypatch.undo()

    renders = []
    original = PdfService.render
    monkeypatch.setattr(PdfService, "render", lambda self, *a, **k: renders.append(a[1]) or original(self, *a, **k))
    first, second = crops(), crops()
    assert [r.status_code for r in first + second] == [200] * 6
    assert [r.content for r in first] == reference == [r.content for r in second]
    assert renders == []  # the reference pass stored the page; every later crop reads it

    page = client.get(f"/api/documents/{doc['id']}/pages/2/image").content
    assert renders == [] and page[:8] == b"\x89PNG\r\n\x1a\n"


def test_pdf_crop_outside_the_page_is_still_rejected(client):
    doc = client.post("/api/documents", files={"file": ("two.pdf", pdf_fixture(), "application/pdf")}).json()
    bad = client.get(f"/api/documents/{doc['id']}/crop", params=dict(x1=0, y1=0, x2=9999, y2=10, page_number=1))
    assert bad.status_code == 422


def test_pdf_crop_of_a_missing_source_is_not_served_from_the_cache(client, request):
    doc = client.post("/api/documents", files={"file": ("two.pdf", pdf_fixture(), "application/pdf")}).json()
    roi = dict(x1=10, y1=10, x2=110, y2=60, page_number=1)
    assert client.get(f"/api/documents/{doc['id']}/crop", params=roi).status_code == 200
    storage = client.app.state.storage
    storage.delete(doc["storage_key"])
    assert client.get(f"/api/documents/{doc['id']}/crop", params=roi).status_code == 404
