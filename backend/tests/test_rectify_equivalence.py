"""V3.2: DET line rectification converts the page to pixels once per batch.

The reference below is ImageService.rectify_quad of 83a4a73, copied verbatim. Every line PNG
of the batch version must be byte-identical to it, on both of its pixel sources (the prefix
crop for a small quad, the whole image for a large one).
"""
import io
import random
from contextlib import closing

import cv2
import numpy as np
import pytest
from PIL import Image

from app.core.config import Settings
from app.services.image_service import ImageService


def reference_rectify_quad(self, image, polygon):
    quad = np.asarray(polygon, dtype=np.float32)
    if (quad.shape != (4, 2) or not np.isfinite(quad).all()
            or not cv2.isContourConvex(quad) or abs(cv2.contourArea(quad)) < 1
            or (quad < 0).any() or (quad[:, 0] > image.width).any()
            or (quad[:, 1] > image.height).any()):
        raise ValueError("Invalid detection quadrilateral")
    width, height = self.rectified_size(quad)
    if width * height > self.settings.max_image_pixels or max(width, height) > self.settings.max_image_dimension:
        raise ValueError("Detection crop exceeds image limits")
    target = np.float32([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]])
    matrix = cv2.getPerspectiveTransform(quad, target)
    right = min(image.width, int(np.ceil(quad[:, 0].max())) + 4)
    bottom = min(image.height, int(np.ceil(quad[:, 1].max())) + 4)
    if right * bottom <= image.width * image.height // 4:
        with closing(image.crop((0, 0, right, bottom))) as prefix:
            pixels = cv2.warpPerspective(np.asarray(prefix), matrix, (width, height),
                                         flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    else:
        pixels = cv2.warpPerspective(np.asarray(image), matrix, (width, height),
                                     flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    with closing(Image.fromarray(pixels)) as crop:
        return self.encode_png(crop)


def page(width, height, seed, mode="RGB"):
    rng = np.random.default_rng(seed)
    pixels = rng.integers(0, 256, (height, width, 3), dtype=np.uint8)
    pixels[: height // 3] //= 7  # flat and noisy areas both
    image = Image.fromarray(pixels)
    return image if mode == "RGB" else image.convert(mode)


def quads(image, count, seed):
    rng = random.Random(seed)
    found = []
    while len(found) < count:
        x, y = rng.uniform(0, image.width - 8), rng.uniform(0, image.height - 8)
        w, h = rng.uniform(4, min(400, image.width - x)), rng.uniform(4, min(90, image.height - y))
        skew = rng.uniform(-3, 3)
        quad = [[x, y], [x + w, y + skew], [x + w, y + h + skew], [x, y + h]]
        quad = [[min(max(a, 0), image.width), min(max(b, 0), image.height)] for a, b in quad]
        array = np.float32(quad)
        if cv2.isContourConvex(array) and abs(cv2.contourArea(array)) >= 1:
            found.append(quad)
    return found


@pytest.mark.parametrize("size,seed", [((1600, 1200), 1), ((1632, 1224), 2), ((640, 480), 3), ((97, 61), 4), ((2000, 1000), 5)])
def test_batch_rectification_is_byte_identical_to_the_per_quad_conversion(size, seed):
    images = ImageService(Settings(_env_file=None))
    image = page(*size, seed)
    batch = quads(image, 30, seed)
    # Both pixel sources of the reference are exercised.
    plans = [images._quad_plan(image, q) for q in batch]
    assert {p[2] == image.size for p in plans} == {True, False} or size == (97, 61)
    expected = [reference_rectify_quad(images, image, q) for q in batch]
    assert images.rectify_quads(image, batch) == expected
    assert [images.rectify_quad(image, q) for q in batch[:3]] == expected[:3]
    assert [Image.open(io.BytesIO(png)).size for png in expected] == [p[1] for p in plans]


@pytest.mark.parametrize("mode", ["L", "RGBA"])
def test_other_image_modes_keep_the_per_quad_conversion(mode):
    images = ImageService(Settings(_env_file=None))
    image = page(400, 300, 9, mode)
    batch = quads(image, 8, 9)
    assert images.rectify_quads(image, batch) == [reference_rectify_quad(images, image, q) for q in batch]


def test_an_invalid_quad_rejects_the_batch_like_before():
    images = ImageService(Settings(_env_file=None))
    image = page(300, 200, 3)
    good = quads(image, 2, 3)
    with pytest.raises(ValueError):
        images.rectify_quads(image, [good[0], [[0, 0], [10, 0], [10, 10]], good[1]])
    with pytest.raises(ValueError):
        images.rectify_quads(image, [[[0, 0], [400, 0], [400, 10], [0, 10]]])  # outside the image
    assert images.rectify_quads(image, []) == []


def test_rectifying_a_large_quad_does_not_hold_the_page_twice():
    """Regression (full_image phase spike): a large quad used np.asarray(page), i.e. Pillow's
    tobytes() chunks plus their join, about twice the page, for every quad of every batch."""
    import tracemalloc
    images = ImageService(Settings(_env_file=None))
    image = page(1600, 1200, 11)
    quad = [[20, 900], [1500, 905], [1500, 960], [20, 955]]
    assert (1500 + 4) * (960 + 4) > 1600 * 1200 // 4  # bottom of the page: whole-image source
    tracemalloc.start()
    images.rectify_quad(image, quad)
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    # One page array plus one ~1 MiB stripe (measured 1.36x); the array interface needs >= 2x.
    assert peak <= 1.5 * 1600 * 1200 * 3


def test_rgb_pixels_equal_the_array_interface_without_its_double_buffer():
    import tracemalloc
    image = page(1600, 1200, 7)
    tracemalloc.start()
    pixels = ImageService.rgb_pixels(image, 1600, 1200)
    _, stripes = tracemalloc.get_traced_memory()
    tracemalloc.reset_peak()
    del pixels
    reference = np.asarray(image)
    _, interface = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert np.array_equal(ImageService.rgb_pixels(image, 1600, 1200), reference)
    assert np.array_equal(ImageService.rgb_pixels(image, 333, 77), reference[:77, :333])
    size = 1600 * 1200 * 3
    assert interface >= 1.9 * size  # Pillow holds the chunks and their join
    assert stripes <= size + 3 * (1 << 20)  # one array and one stripe
