"""The bit-parallel distance row must reproduce the textbook recurrence exactly, so Hirschberg
picks the same split and Error Analysis returns the same events, counts and order as before."""
import random

import pytest

from app.services import metrics_service
from app.services.metrics_service import (
    _distance_row,
    _distance_row_reference,
    align_errors,
    error_breakdown,
    levenshtein,
)

ALPHABETS = ["ab", "abc ", "กขคง ่้ั", "0O1lI|", "abcdefghijklmnopqrstuvwxyz ."]


def _strings(rng, alphabet, low, high):
    return "".join(rng.choice(alphabet) for _ in range(rng.randint(low, high)))


@pytest.mark.parametrize("alphabet", ALPHABETS)
def test_distance_row_matches_reference_on_random_text(alphabet):
    rng = random.Random(f"row-{alphabet}")
    for _ in range(300):
        # Lengths cross the 64-bit word boundary on purpose (Python ints have no word size,
        # but carries between bits are where a wrong mask would show).
        a, b = _strings(rng, alphabet, 0, 140), _strings(rng, alphabet, 0, 140)
        assert _distance_row(a, b) == _distance_row_reference(a, b)
        assert _distance_row(a[::-1], b[::-1]) == _distance_row_reference(a[::-1], b[::-1])


def test_distance_row_matches_reference_on_tokens_and_edges():
    rng = random.Random("tokens")
    words = ["บริษัท", "จำกัด", "เลขที่", "123", "ถนน", "", " "]
    for _ in range(300):
        a = [rng.choice(words) for _ in range(rng.randint(0, 90))]
        b = [rng.choice(words) for _ in range(rng.randint(0, 90))]
        assert _distance_row(a, b) == _distance_row_reference(a, b)
    for a, b in [("", ""), ("", "abc"), ("abc", ""), ("a", "a"), ("a", "b"), ("x" * 200, "x" * 200),
                 ("x" * 200, "y" * 200), ("ab" * 100, "ba" * 100)]:
        assert _distance_row(a, b) == _distance_row_reference(a, b)


def _reference_alignment(monkeypatch, *args):
    with monkeypatch.context() as patch:
        patch.setattr(metrics_service, "_distance_row", _distance_row_reference)
        return align_errors(*args)


@pytest.mark.parametrize("alphabet", ALPHABETS)
def test_alignment_events_are_identical_to_the_reference_recurrence(monkeypatch, alphabet):
    rng = random.Random(f"align-{alphabet}")
    for _ in range(120):
        truth = _strings(rng, alphabet, 0, 160)
        # OCR-like prediction: mostly the truth with local edits, sometimes unrelated text.
        if rng.random() < 0.2:
            prediction = _strings(rng, alphabet, 0, 160)
        else:
            chars = list(truth)
            for _ in range(rng.randint(0, 12)):
                at = rng.randint(0, len(chars))
                op = rng.choice("ids")
                if op == "i":
                    chars.insert(at, rng.choice(alphabet))
                elif chars and at < len(chars):
                    chars[at:at + 1] = [] if op == "d" else [rng.choice(alphabet)]
            prediction = "".join(chars)
        fast = align_errors(truth, prediction)
        assert fast == _reference_alignment(monkeypatch, truth, prediction)
        assert len(fast) == levenshtein(truth, prediction) == _distance_row_reference(truth, prediction)[-1]


def test_requested_level_returns_the_same_events_as_the_full_breakdown():
    rng = random.Random("levels")
    for _ in range(40):
        truth = _strings(rng, "บริษัทจำกัด 0123 ", 0, 80)
        prediction = _strings(rng, "บริษัทจำกัด 0123 ", 0, 80)
        full = error_breakdown(prediction, truth)
        for level in ("char", "word"):
            assert error_breakdown(prediction, truth, levels=(level,)) == [e for e in full if e["error_level"] == level]
    assert error_breakdown("abc", "abd", levels=()) == []
