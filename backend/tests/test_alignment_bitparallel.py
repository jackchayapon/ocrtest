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


def _reference_breakdown(monkeypatch, *args, **kwargs):
    with monkeypatch.context() as patch:
        patch.setattr(metrics_service, "_distance_row", _distance_row_reference)
        return error_breakdown(*args, **kwargs)


def _ocr_like(rng, truth, alphabet, edits):
    chars = list(truth)
    for _ in range(edits):
        at = rng.randint(0, len(chars))
        op = rng.choice("ids")
        if op == "i":
            chars.insert(at, rng.choice(alphabet))
        elif chars and at < len(chars):
            chars[at:at + 1] = [] if op == "d" else [rng.choice(alphabet)]
    return "".join(chars)


def test_full_breakdown_types_positions_and_words_match_reference(monkeypatch):
    # Every event field (level, type, expected/predicted unit, positions, context) at both
    # levels, on Thai text with stacked combining marks, digits and Latin.
    rng = random.Random("breakdown")
    alphabet = "บริษัทจำกัดเลขที่ ก่ั้ ๋ำ 0123 Ab."
    for _ in range(60):
        truth = _strings(rng, alphabet, 0, 120)
        prediction = _ocr_like(rng, truth, alphabet, rng.randint(0, 10))
        assert error_breakdown(prediction, truth) == _reference_breakdown(monkeypatch, prediction, truth)


@pytest.mark.parametrize(("truth", "prediction"), [
    ("ab" * 60, "ba" * 60), ("a" * 90, "a" * 40), ("aaaa", "aa"), ("abcabcabc", "cbacbacba"),
    ("ก่ก่ก่ก่", "ก้ก้ก้"), ("กกกกก", "ขขข"), ("x y x y x y", "y x y x y x"), ("ำำำ", "ําํา"),
])
def test_tie_breaking_between_equal_cost_alignments_is_unchanged(monkeypatch, truth, prediction):
    # Many optimal alignments exist; which one is reported depends only on the distance values
    # and the leftmost-minimum split, so it must not change.
    assert align_errors(truth, prediction) == _reference_alignment(monkeypatch, truth, prediction)
    assert error_breakdown(prediction, truth) == _reference_breakdown(monkeypatch, prediction, truth)


def test_unicode_normalization_is_applied_before_alignment(monkeypatch):
    import unicodedata
    # NFD input (e + combining acute) is aligned as its NFC form, exactly as before.
    truth, prediction = "café résumé ๑๒๓", "café résumé ๑๒๓"
    assert unicodedata.normalize("NFC", prediction) == truth
    assert error_breakdown(prediction, truth) == [] == _reference_breakdown(monkeypatch, prediction, truth)
    # A real difference inside a combining sequence is still reported at the same place.
    wrong = "cafè résumé ๑๒๓"
    assert error_breakdown(wrong, truth) == _reference_breakdown(monkeypatch, wrong, truth)
    assert [e["error_type"] for e in error_breakdown(wrong, truth, levels=("char",))] == ["substitution"]
    # Sara am (U+0E33) and nikhahit + sara aa (U+0E4D U+0E32) are not NFC-equivalent: the
    # unit count and events are those of the reference recurrence.
    assert error_breakdown("นํา", "นำ") == _reference_breakdown(monkeypatch, "นํา", "นำ")


def test_long_text_alignment_matches_reference(monkeypatch):
    # Document-length pairs (up to ~2,500 code points, i.e. tens of 64-bit words per column).
    rng = random.Random("long")
    alphabet = "บริษัทจำกัดเลขที่ถนน ่้ั 0123456789 abcdef\n"
    for length, edits in [(700, 30), (1600, 80), (2500, 120)]:
        truth = _strings(rng, alphabet, length, length)
        prediction = _ocr_like(rng, truth, alphabet, edits)
        fast = align_errors(truth, prediction)
        assert fast == _reference_alignment(monkeypatch, truth, prediction)
        assert len(fast) == levenshtein(truth, prediction)
