"""A page with known lines for full-stack full-image journeys. Test-only.

``frontend/tests/fixtures/journey-full-image.png`` is a synthetic page of five text lines at
known positions. The page carries one colour mark in its corner and every line carries its own,
so the test-only upstream can tell which image it was sent and answer the way a detector and a
recognizer with a known behaviour would: a different region order, a missing region, a split
line, two lines in one region, an extra region, a misread character.

Nothing here is imported by application code, no model is called, and the Ground Truth of a
journey is still what the user confirms in the browser.
"""

import io
from email.parser import BytesParser
from email.policy import default

import httpx
from PIL import Image, ImageDraw, ImageFont

PAGE = (812, 532)
PAGE_MARK = (7, 77, 177)
MARK = 8  # side of a mark, px
TEXTS = [
    "บริษัท ซีดีจี จำกัด",
    "Invoice No. INV-2569-0042",
    "Total amount 1,250.00 THB",
    "วันที่ 7 ธันวาคม 2569",
    "Tax ID 0105537000001",
]
BOXES = [[60, 60 + 88 * i, 60 + width, 108 + 88 * i] for i, width in enumerate((208, 348, 348, 254, 298))]
SPLIT_AT = 240  # the third line can be reported as two regions, cut between its second and third word
STRAY = [60, 484, 200, 520]  # a region below every line


def line_mark(index):
    return (251, 11 + 40 * index, 7)


def polygon(box):
    x1, y1, x2, y2 = box
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]


def render(font_path, size=26):
    """The page as PNG bytes. Only used to (re)create the committed fixture file."""
    image = Image.new("RGB", PAGE, "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(font_path, size)
    draw.rectangle([0, 0, MARK - 1, MARK - 1], fill=PAGE_MARK)
    for index, (text, (x1, y1, _x2, y2)) in enumerate(zip(TEXTS, BOXES, strict=True)):
        top = (y1 + y2 - MARK) // 2
        draw.rectangle([x1 + 4, top, x1 + 3 + MARK, top + MARK - 1], fill=line_mark(index))
        draw.text((x1 + 24, (y1 + y2) // 2), text, fill=(20, 20, 20), font=font, anchor="lm")
    output = io.BytesIO()
    image.save(output, format="PNG", optimize=True)
    return output.getvalue()


def identify(png):
    """``("page", None)``, ``("line", index)`` or ``None`` for any other image."""
    try:
        with Image.open(io.BytesIO(png)) as image:
            if image.size == PAGE:
                return ("page", None) if image.convert("RGB").getpixel((MARK // 2, MARK // 2)) == PAGE_MARK else None
            if image.width * image.height > PAGE[0] * PAGE[1]:
                return None
            colours = {colour for _count, colour in image.convert("RGB").getcolors(image.width * image.height) or []}
    except Exception:
        return None
    for index in range(len(TEXTS)):
        if line_mark(index) in colours:
            return "line", index
    return None


def region(index, text=None, box=None):
    return dict(text=TEXTS[index] if text is None else text, polygon=polygon(box or BOXES[index]),
                rec_score=0.93, det_score=0.95)


def split(index):
    x1, y1, x2, y2 = BOXES[index]
    left, right = TEXTS[index].split(" ", 2)[:2], TEXTS[index].split(" ", 2)[2]
    return (region(index, " ".join(left), [x1, y1, SPLIT_AT, y2]),
            region(index, right, [SPLIT_AT + 2, y1, x2, y2]))


def merged(first, second):
    return dict(text=f"{TEXTS[first]} {TEXTS[second]}", rec_score=0.9, det_score=0.9,
                polygon=polygon([BOXES[first][0], BOXES[first][1], max(BOXES[first][2], BOXES[second][2]), BOXES[second][3]]))


# Behaviour of the custom engine on the journey page, selected by the model the pipeline asks
# for (version, DET weight, REC weight). Each list is in the order the "detector" reports.
SCENARIOS = {
    # Every line read correctly, reported bottom to top.
    ("5", "baseline", "baseline"): lambda: [region(i) for i in (4, 3, 2, 1, 0)],
    # One line not detected, one character misread ("0042" -> "0043").
    ("5", "thai_ft_v1", "baseline"): lambda: [
        region(0), region(1, TEXTS[1][:-1] + "3"), region(2), region(4)],
    # One line reported as two regions, left then right, and one region that is not a line.
    ("5", "thai_ft_v2", "baseline"): lambda: [
        region(0), region(1), *split(2), region(3), region(4), region(0, "###", STRAY)],
    # Two lines reported as one region.
    ("5", "baseline", "thai_ft_v1"): lambda: [region(0), region(1), region(2), merged(3, 4)],
    # One line reported as two regions, right part first.
    ("5", "baseline", "thai_ft_v2"): lambda: [
        region(0), region(1), *reversed(split(2)), region(3), region(4)],
    # A region whose recognition returned nothing.
    ("5", "thai_ft_v1", "thai_ft_v1"): lambda: [
        region(0), region(1), region(2, ""), region(3), region(4)],
}


def integrated(params):
    """Response data of ``/ocr-results?engine=custom`` for the journey page."""
    key = (params.get("version"), params.get("det_model"), params.get("rec_model"))
    lines = SCENARIOS.get(key, lambda: [region(i) for i in range(len(TEXTS))])()
    return {"text": "\n".join(line["text"] for line in lines), "confidence": 0.93, "lines": lines}


def detection():
    """One detection result for the journey page: the five lines, top to bottom."""
    return {"dt_polys": [polygon(box) for box in BOXES], "dt_scores": [0.95] * len(BOXES)}


def upstream(request):
    """The upstream's answer when the request carries the journey page or its lines, else ``None``."""
    path = request.url.path
    if not path.endswith(("ocr-results", "text-detection-batches", "text-recognition-batches")):
        return None
    message = BytesParser(policy=default).parsebytes(
        b"Content-Type: " + request.headers.get("content-type", "").encode() + b"\r\n\r\n" + request.content)
    images = [part.get_payload(decode=True) for part in message.iter_parts()
              if part.get_param("name", header="content-disposition") in ("image", "images")]
    kinds = [identify(image) for image in images]
    meta = {"request_id": "journey-fixture", "duration_ms": 50, "service": "test-only-upstream", "model": "test-only-model"}
    if path.endswith("ocr-results"):
        if kinds != [("page", None)] or request.url.params.get("engine") != "custom":
            return None
        return httpx.Response(200, json={"data": integrated(request.url.params), "meta": meta})
    if path.endswith("text-detection-batches"):
        if kinds != [("page", None)]:
            return None
        return httpx.Response(200, json={"data": {
            "contract_version": "leaf-inference-v1", "kind": "text_detection_batch", "count": 1,
            "result": {"results": [detection()]}}, "meta": meta})
    if not kinds or any(kind is None or kind[0] != "line" for kind in kinds) or request.url.params.get("model") == "thai_ft_v2":
        return None
    return httpx.Response(200, json={"data": {
        "results": [{"text": TEXTS[index], "confidence": 0.97} for _kind, index in kinds], "count": len(kinds)}, "meta": meta})
