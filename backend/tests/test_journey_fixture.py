"""The journey page and the test-only upstream that answers for it stay in step."""

import io
from pathlib import Path

import httpx
from PIL import Image

from tests import journey_fixture as journey
from tests.upstream_fixture import response as default_response

PAGE_FILE = Path(__file__).resolve().parents[2] / "frontend" / "tests" / "fixtures" / "journey-full-image.png"


def png(image):
    output = io.BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


def page():
    return Image.open(io.BytesIO(PAGE_FILE.read_bytes())).convert("RGB")


def post(path, images, field, **params):
    files = [(field, (f"{index}.png", data, "image/png")) for index, data in enumerate(images)]
    request = httpx.Request("POST", f"https://test-upstream.invalid/api/v1/{path}", params=params, files=files)
    request.read()
    return request


def test_the_committed_page_is_the_page_the_upstream_knows():
    data = PAGE_FILE.read_bytes()
    assert journey.identify(data) == ("page", None)
    image = page()
    assert image.size == journey.PAGE
    for index, box in enumerate(journey.BOXES):
        assert journey.identify(png(image.crop(tuple(box)))) == ("line", index)
    # Parts of the page that hold no line mark, and any other image, are not recognised.
    assert journey.identify(png(image.crop(tuple(journey.STRAY)))) is None
    assert journey.identify(png(Image.new("RGB", journey.PAGE, "white"))) is None
    assert journey.identify(png(Image.new("RGB", (300, 200), "white"))) is None
    assert journey.identify(b"not an image") is None


def test_regions_stay_inside_the_page_and_lines_do_not_touch():
    width, height = journey.PAGE
    boxes = [*journey.BOXES, journey.STRAY]
    assert all(0 <= x1 < x2 <= width and 0 <= y1 < y2 <= height for x1, y1, x2, y2 in boxes)
    assert all(upper[3] < lower[1] for upper, lower in zip(boxes, boxes[1:], strict=False))
    for behaviour in journey.SCENARIOS.values():
        for line in behaviour():
            assert all(0 <= x <= width and 0 <= y <= height for x, y in line["polygon"])


def test_each_behaviour_differs_from_the_reference_in_the_way_it_is_named_for():
    def texts(*key):
        return [line["text"] for line in journey.SCENARIOS[key]()]

    reference = journey.TEXTS
    assert texts("5", "baseline", "baseline") == reference[::-1]
    missing = texts("5", "thai_ft_v1", "baseline")
    assert len(missing) == 4 and reference[3] not in missing
    assert missing[1] != reference[1] and missing[1][:-1] == reference[1][:-1]
    parts = texts("5", "thai_ft_v2", "baseline")
    assert len(parts) == 7 and " ".join(parts[2:4]) == reference[2] and parts[-1] == "###"
    assert texts("5", "baseline", "thai_ft_v1") == [*reference[:3], f"{reference[3]} {reference[4]}"]
    swapped = texts("5", "baseline", "thai_ft_v2")
    assert len(swapped) == 6 and " ".join(reversed(swapped[2:4])) == reference[2]
    assert texts("5", "thai_ft_v1", "thai_ft_v1") == [*reference[:2], "", *reference[3:]]
    # Any other model reads the page as it is.
    assert journey.integrated({"version": "6", "det_model": "baseline", "rec_model": "baseline"})["text"] == "\n".join(reference)


def test_upstream_answers_only_for_the_journey_page_and_its_lines():
    data = PAGE_FILE.read_bytes()
    image = page()
    other = png(Image.new("RGB", (300, 200), "white"))

    integrated = journey.upstream(post("ocr-results", [data], "image", engine="custom", version="5",
                                       det_model="baseline", rec_model="baseline"))
    assert [line["text"] for line in integrated.json()["data"]["lines"]] == journey.TEXTS[::-1]
    assert journey.upstream(post("ocr-results", [other], "image", engine="custom", version="5")) is None
    assert journey.upstream(post("ocr-results", [data], "image", engine="paddle")) is None

    detection = journey.upstream(post("text-detection-batches", [data], "images", version="6", model="thai_ft_v1"))
    result = detection.json()["data"]
    assert (result["kind"], result["count"], len(result["result"]["results"][0]["dt_polys"])) == ("text_detection_batch", 1, 5)
    assert journey.upstream(post("text-detection-batches", [other], "images", version="6")) is None

    crops = [png(image.crop(tuple(journey.BOXES[index]))) for index in (2, 0, 4)]
    recognition = journey.upstream(post("text-recognition-batches", crops, "images", version="5", model="thai_ft_v6"))
    assert [item["text"] for item in recognition.json()["data"]["results"]] == [journey.TEXTS[index] for index in (2, 0, 4)]
    assert journey.upstream(post("text-recognition-batches", [crops[0], other], "images", version="5")) is None
    assert journey.upstream(post("layout-predictions", [data], "image")) is None

    # Requests the journey does not answer still get the suite's fixed answer.
    fallback = default_response(post("ocr-results", [other], "image", engine="custom"))
    assert fallback.json()["data"]["text"] == "บริษัท ซีดีจี จำกัด"
