"""V3.1 regression for SEC-1: Evaluation Contract v2 over stored OCR lines (a run without usable
detector boxes) has the same size limits as the detector-box path: 128 units, 32,768 characters.

At c86cb8e the limit was checked on the detector boxes only, so a run without boxes was compared
whatever its size (reviewer measurement: 100,000 lines, 12 s, about 98 MB of heap), synchronously
and without authentication. An oversized request is refused with 422 before any comparison; nothing
is truncated and no partial result is returned.
"""
import pytest

from tests.test_v31_evaluation_v2_api import make_case, v2


def text_only_case(client, document, settings, lines):
    return make_case(client, document, settings, ocr_lines=lines, boxes=[], reference_boxes=[], gt=["หนึ่ง", "สอง"])


def test_the_largest_accepted_text_only_comparison_still_works(client, registered_catalog, document, settings):
    lines = [f"บรรทัด {index}" for index in range(128)]
    root, run_id, _, references = text_only_case(client, document, settings, lines)
    response = client.post(root + "/spatial-comparison", json=v2(run_id, references, None))
    assert response.status_code == 200, response.text
    body = response.json()
    assert [box["id"] for box in body["boxes"]] == [f"line:{index}" for index in range(128)]  # the stored OCR lines
    assert [box["text"] for box in body["boxes"]] == lines  # nothing dropped, nothing shortened


@pytest.mark.parametrize(("name", "lines"), [
    ("129 lines", [f"บรรทัด {index}" for index in range(129)]),
    ("32,769 characters in two lines", ["ก" * 32_768, "ข"]),
    ("16,000 lines", ["x"] * 16_000),
], ids=lambda value: value if isinstance(value, str) else "")
def test_an_oversized_text_only_comparison_is_refused(client, registered_catalog, document, settings, name, lines):
    root, run_id, _, references = text_only_case(client, document, settings, lines)
    for method, path in ((client.post, "/spatial-comparison"), (client.put, "/full-image-alignment")):
        response = method(root + path, json=v2(run_id, references, None))
        assert response.status_code == 422, f"{path}: {response.status_code}"
        assert "limits" in response.text and "boxes" not in response.json()  # refused, not a partial result
    # Nothing was stored, and the v1 path of the same run is unaffected by the refusal.
    assert not (client.get(root).json().get("full_image_alignment") or {}).get(run_id)
    assert client.post(root + "/evaluate", json=dict(mode="whole_document")).status_code == 200
