"""The faster `_edit_script` must return exactly the alignment of the version it replaced (frozen
below as the specification): same errors, same tie-breaking, same order. Error Analysis groups and
counts are built from this script, so any difference would change what users see."""
import random
from array import array

import pytest

from app.services.metrics_service import _distance_row_reference, _edit_script


def previous_edit_script(reference, prediction, ref_offset, pred_offset, script):
    prefix = 0
    while prefix < min(len(reference), len(prediction)) and reference[prefix] == prediction[prefix]:
        prefix += 1
    reference, prediction = reference[prefix:], prediction[prefix:]
    ref_offset, pred_offset = ref_offset + prefix, pred_offset + prefix
    suffix = 0
    while suffix < min(len(reference), len(prediction)) and reference[-suffix - 1] == prediction[-suffix - 1]:
        suffix += 1
    if suffix:
        reference, prediction = reference[:-suffix], prediction[:-suffix]
    if not reference:
        for j in range(len(prediction)):
            script.extend((-1, pred_offset + j))
        return
    if not prediction:
        for i in range(len(reference)):
            script.extend((ref_offset + i, -1))
        return
    if min(len(reference), len(prediction)) == 1:
        rows = [list(range(len(prediction) + 1))]
        for i, left in enumerate(reference, 1):
            row = [i]
            for j, right in enumerate(prediction, 1):
                row.append(min(row[-1] + 1, rows[-1][j] + 1, rows[-1][j - 1] + (left != right)))
            rows.append(row)
        result, i, j = [], len(reference), len(prediction)
        while i or j:
            if i and j and rows[i][j] == rows[i - 1][j - 1] + (reference[i - 1] != prediction[j - 1]):
                if reference[i - 1] != prediction[j - 1]:
                    result.append((ref_offset + i - 1, pred_offset + j - 1))
                i, j = i - 1, j - 1
            elif i and rows[i][j] == rows[i - 1][j] + 1:
                result.append((ref_offset + i - 1, -1))
                i -= 1
            else:
                result.append((-1, pred_offset + j - 1))
                j -= 1
        for positions in reversed(result):
            script.extend(positions)
        return
    middle = len(reference) // 2
    left = _distance_row_reference(reference[:middle], prediction)
    right = _distance_row_reference(reference[middle:][::-1], prediction[::-1])
    split = min((left[j] + right[len(prediction) - j], j) for j in range(len(prediction) + 1))[1]
    previous_edit_script(reference[:middle], prediction[:split], ref_offset, pred_offset, script)
    previous_edit_script(reference[middle:], prediction[split:], ref_offset + middle, pred_offset + split, script)


def scripts(a, b):
    new, old = array("q"), array("q")
    _edit_script(a, b, 0, 0, new)
    previous_edit_script(a, b, 0, 0, old)
    return new, old


@pytest.mark.parametrize("alphabet", ["ab", "abc ", "กขคง ่้ั", "0O1lI|", "abcdefghijklmnopqrstuvwxyz ."])
def test_same_alignment_as_before_on_random_text(alphabet):
    rng = random.Random(f"script-{alphabet}")
    for _ in range(250):
        a = "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 120)))
        # Mostly similar texts (real OCR), sometimes unrelated ones: many tied optimal alignments.
        b = "".join(c if rng.random() > 0.2 else rng.choice(alphabet) for c in a) if rng.random() < 0.7 else \
            "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 120)))
        if rng.random() < 0.3:
            cut = rng.randint(0, len(b))
            b = b[:cut] + b[cut + rng.randint(0, 5):]
        new, old = scripts(a, b)
        assert new == old, (a, b)


def test_same_alignment_as_before_on_tokens():
    rng = random.Random("script-tokens")
    words = ["บริษัท", "จำกัด", "เลขที่", "123", "ถนน", "นาย", "นาง"]
    for _ in range(250):
        a = [rng.choice(words) for _ in range(rng.randint(0, 60))]
        b = [w if rng.random() > 0.25 else rng.choice(words) for w in a][: rng.randint(0, len(a) + 1)]
        new, old = scripts(a, b)
        assert new == old, (a, b)
