"""V3.1 regression for BIT-1: the bit-parallel distance row keeps a bounded match table.

At c86cb8e the table had one mask of len(reference) bits for every distinct reference unit, used
or not: a 50,000 code point Ground Truth without repeats cost about 170 MB for a 300 character
prediction (the textbook recurrence at fd5e43c needs O(n)). The values must not change: the bounded
path is compared with the textbook recurrence, and tie-breaking is pinned with fixed events (BIT-3).
"""
import random
import tracemalloc

import pytest

from app.services import metrics_service
from app.services.metrics_service import (
    _distance_row,
    _distance_row_reference,
    align_errors,
    levenshtein,
)

MIB = 1024 * 1024
TABLE_BUDGET = 16 * MIB  # the documented bound on match masks kept at once (MATCH_TABLE_BITS / 8)


def set_budget(monkeypatch, bits):
    # raising=False: at c86cb8e there is no budget, and these tests then exercise its only path.
    monkeypatch.setattr(metrics_service, "MATCH_TABLE_BITS", bits, raising=False)


def distinct(count, start=0x4E00):
    """``count`` different code points (CJK ideographs, then Hangul): a legitimate high-cardinality text."""
    return "".join(chr(start + i) for i in range(count))


def peak_of(function, *args):
    tracemalloc.start()
    try:
        result = function(*args)
        return result, tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def test_reference_without_repeats_and_a_short_prediction_needs_no_large_table():
    reference = distinct(50_000)
    prediction = reference[:150] + "x" + reference[49_849:]  # 150 + 1 + 151 units, one of them foreign
    # Known by construction: of the 50,000 - 150 - 151 = 49,699 middle units one is replaced by "x"
    # and 49,698 are deleted. No cheaper script exists: 49,698 is the length difference and "x"
    # matches nothing.
    distance, peak = peak_of(levenshtein, reference, prediction)
    assert distance == 49_699
    assert peak < 4 * MIB, f"{peak / MIB:.1f} MiB"  # c86cb8e: about 170 MiB


def test_two_long_high_cardinality_texts_stay_inside_the_table_budget():
    count = 40_000  # 40,000 x 40,000 bits = 190 MiB of masks if all were kept
    reference = distinct(count)
    units = list(reference)
    # Known edits, far apart, on units that occur once: 200 deletions and 200 substitutions.
    for at in range(100, count, 200):
        units[at] = None
    for at in range(50, count, 200):
        units[at] = "가"  # Hangul GA: not in the reference
    prediction = "".join(u for u in units if u is not None)
    distance, peak = peak_of(levenshtein, reference, prediction)
    assert distance == 400
    # Budget (16 MiB of masks) + positions + the columns in flight; far below the 190 MiB table.
    assert peak < TABLE_BUDGET + 16 * MIB, f"{peak / MIB:.1f} MiB"
    assert metrics_service.MATCH_TABLE_BITS == TABLE_BUDGET * 8
    assert len(set(prediction)) * len(reference) > metrics_service.MATCH_TABLE_BITS  # the bounded path ran


CASES = [
    ("repeated characters", lambda rng: ("a" * rng.randint(0, 150), "a" * rng.randint(0, 150))),
    ("two letters", lambda rng: ("".join(rng.choice("ab") for _ in range(rng.randint(0, 150))),
                                 "".join(rng.choice("ab") for _ in range(rng.randint(0, 150))))),
    ("high cardinality", lambda rng: ("".join(rng.sample(distinct(400), rng.randint(0, 200))),
                                      "".join(rng.sample(distinct(400), rng.randint(0, 200))))),
    ("Thai with combining marks", lambda rng: ("".join(rng.choice("กขค่้๊็ัิีึืุู์ำ ") for _ in range(rng.randint(0, 150))),
                                               "".join(rng.choice("กขค่้๊็ัิีึืุู์ำ ") for _ in range(rng.randint(0, 150))))),
    ("tokens", lambda rng: ([rng.choice(["บริษัท", "จำกัด", "", " ", "123"]) for _ in range(rng.randint(0, 90))],
                            [rng.choice(["บริษัท", "จำกัด", "", " ", "123"]) for _ in range(rng.randint(0, 90))])),
]


@pytest.mark.parametrize("budget", [1, 64, 1024])  # 1 bit: every lookup rebuilds its mask
@pytest.mark.parametrize(("name", "make"), CASES, ids=[name for name, _ in CASES])
def test_bounded_table_gives_exactly_the_textbook_row(monkeypatch, budget, name, make):
    set_budget(monkeypatch, budget)
    rng = random.Random(f"{name}-{budget}")
    for _ in range(150):
        reference, prediction = make(rng)
        assert _distance_row(reference, prediction) == _distance_row_reference(reference, prediction)
        assert _distance_row(prediction, reference) == _distance_row_reference(prediction, reference)


@pytest.mark.parametrize("budget", [1, TABLE_BUDGET * 8])
def test_alignment_through_the_bounded_table_is_the_reference_alignment(monkeypatch, budget):
    rng = random.Random("bounded-align")
    alphabet = distinct(60) + "กข่้ "
    samples = [("".join(rng.choice(alphabet) for _ in range(rng.randint(0, 160))),
                "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 160)))) for _ in range(80)]
    with monkeypatch.context() as patch:
        patch.setattr(metrics_service, "_distance_row", _distance_row_reference)
        expected = [align_errors(a, b) for a, b in samples]
    set_budget(monkeypatch, budget)
    assert [align_errors(a, b) for a, b in samples] == expected


@pytest.mark.parametrize(("reference", "prediction", "expected"), [
    ("", "", [0]), ("", "ab", [0, 1, 2]), ("ab", "", [2]), ("a", "a", [1, 0]), ("abc", "abc", [3, 2, 1, 0]),
])
def test_empty_and_trivial_rows(reference, prediction, expected):
    assert _distance_row(reference, prediction) == expected


def test_unhashable_units_fall_back_to_the_textbook_recurrence():
    """BIT-2: fd5e43c compared units with ``!=`` only; unhashable units still work."""
    assert levenshtein([[1], [2], [3]], [[1], [3]]) == 1
    assert _distance_row([[1], [2]], [[2]]) == _distance_row_reference([[1], [2]], [[2]])


def events(reference, prediction):
    return [(e["error_type"][0], e["ground_truth_position"], e["ocr_position"]) for e in align_errors(reference, prediction)]


@pytest.mark.parametrize(("reference", "prediction", "expected"), [
    # BIT-3: equal-cost alignments exist; these are the ones fd5e43c and c86cb8e both report
    # (review evidence golden_ties.*). Fixed values, not computed by the code under test.
    ("ab", "ba", [("d", 0, None), ("i", None, 1)]),
    ("aaaa", "aa", [("d", 2, None), ("d", 3, None)]),
    ("abc", "cab", [("i", None, 0), ("d", 2, None)]),
    ("xay", "ya", [("s", 0, 0), ("d", 2, None)]),
    ("aa", "b", [("d", 0, None), ("s", 1, 0)]),
])
def test_tie_breaking_is_pinned_to_fixed_events(monkeypatch, reference, prediction, expected):
    assert events(reference, prediction) == expected
    set_budget(monkeypatch, 1)
    assert events(reference, prediction) == expected
