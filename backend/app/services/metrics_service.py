import re
import unicodedata
from array import array
from collections import OrderedDict
from collections.abc import Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from threading import Lock

from pythainlp.tokenize import word_tokenize

from app.services.word_lexicon import thai_lexicon


def normalize_text(text: str) -> str:
    """NFC, normalize newlines, collapse whitespace and trim."""
    return re.sub(
        r"\s+", " ", unicodedata.normalize("NFC", text).replace("\r\n", "\n").replace("\r", "\n")
    ).strip()


def character_text(text: str) -> str:
    """CER and character alignment include normalized spaces."""
    return normalize_text(text)


class _WordCache:
    """Thai tokenizations already made in this request, by normalized text. newmm over the
    read-only lexicon is a pure function of the text, so a hit returns exactly what tokenizing
    again would. The same Ground Truth is tokenized for every run of a case (and several times per
    comparison); this keeps it to once. Bounded by characters held, not entries, so long documents
    cannot grow it."""

    def __init__(self, characters):
        self.budget, self.held, self.items, self.lock = characters, 0, OrderedDict(), Lock()

    def words(self, text):
        with self.lock:
            hit = self.items.get(text)
            if hit is not None:
                self.items.move_to_end(text)
                return list(hit)
        words = tuple(word for word in word_tokenize(text, engine="newmm", custom_dict=thai_lexicon()) if word.strip())
        if len(text) <= self.budget // 8:
            with self.lock:
                if text not in self.items:
                    self.items[text] = words
                    self.held += len(text)
                    while self.held > self.budget:
                        old, _ = self.items.popitem(last=False)
                        self.held -= len(old)
        return list(words)


# Request-owned (see request_word_cache): nothing derived from Ground Truth outlives the request
# that computed it. At most 64k characters of text (texts up to 8k each) and their tokens: ~1-2 MB.
_THAI_WORDS: ContextVar[_WordCache | None] = ContextVar("thai_words", default=None)


@contextmanager
def request_word_cache(characters=64 * 1024):
    token = _THAI_WORDS.set(_WordCache(characters))
    try:
        yield
    finally:
        _THAI_WORDS.reset(token)


def tokenize_words(text: str, thai: bool = True) -> list[str]:
    text = normalize_text(text)
    if not text:
        return []
    if thai:
        cache = _THAI_WORDS.get()
        if cache is not None:
            return cache.words(text)
        return [word for word in word_tokenize(text, engine="newmm", custom_dict=thai_lexicon()) if word.strip()]
    return text.split()


def calculate_cer(reference, hypothesis, return_counts=False, ignore_whitespace=False):
    ref, hyp = character_text(reference), character_text(hypothesis)
    if ignore_whitespace:
        ref, hyp = re.sub(r"\s+", "", ref), re.sub(r"\s+", "", hyp)
    distance = levenshtein(ref, hyp)
    rate = distance / len(ref) if ref else (0.0 if not hyp else 1.0)
    return (rate, distance, len(ref)) if return_counts else rate


def calculate_wer(reference, hypothesis, thai=True, return_counts=False):
    ref, hyp = tokenize_words(reference, thai), tokenize_words(hypothesis, thai)
    distance = levenshtein(ref, hyp)
    rate = distance / len(ref) if ref else (0.0 if not hyp else 1.0)
    return (rate, distance, len(ref)) if return_counts else rate


def is_exact_match(reference, hypothesis):
    return normalize_text(reference) == normalize_text(hypothesis)


def levenshtein(reference: Sequence, prediction: Sequence) -> int:
    if reference == prediction:
        return 0
    # Remove common context before the quadratic DP; long near-exact OCR remains fast.
    prefix = 0
    while prefix < min(len(reference), len(prediction)) and reference[prefix] == prediction[prefix]:
        prefix += 1
    reference, prediction = reference[prefix:], prediction[prefix:]
    suffix = 0
    while (
        suffix < min(len(reference), len(prediction))
        and reference[-suffix - 1] == prediction[-suffix - 1]
    ):
        suffix += 1
    if suffix:
        reference, prediction = reference[:-suffix], prediction[:-suffix]
    if not reference or not prediction:
        return max(len(reference), len(prediction))
    if len(reference) < len(prediction):
        reference, prediction = prediction, reference
    return _distance_row(reference, prediction)[-1]


# Match masks kept in memory at once by `_distance_row`, in bits (16 MiB of mask data). A mask has
# one bit per reference unit, so the table of a text with many distinct units grows with
# distinct units x length: 100,000 distinct code points would need 1.25 GB.
MATCH_TABLE_BITS = 128 * 1024 * 1024


def _match_masks(reference: Sequence, prediction: Sequence):
    """unit -> bit mask of its positions in ``reference``, as a lookup function.

    Only units that occur in ``prediction`` are ever looked up, so only those get a mask. When all
    of them fit `MATCH_TABLE_BITS` the masks are built once (every ordinary document). Otherwise
    the positions are kept (linear in the reference) and masks are built on demand, with at most
    as many held as fit the budget: the same values, bounded memory, at most one extra pass over a
    mask per prediction unit.
    """
    m, wanted = len(reference), set(prediction)
    if len(wanted) * m <= MATCH_TABLE_BITS:
        match = dict.fromkeys(wanted, 0)  # every unit that will be looked up, so no default needed
        for i, unit in enumerate(reference):
            if unit in match:
                match[unit] |= 1 << i
        return match.__getitem__
    positions: dict = {}  # unit -> one position, or a list of positions
    for i, unit in enumerate(reference):
        if unit in wanted:
            seen = positions.get(unit)
            if seen is None:
                positions[unit] = i
            elif isinstance(seen, list):
                seen.append(i)
            else:
                positions[unit] = [seen, i]
    width, capacity, held = (m + 7) // 8, max(1, MATCH_TABLE_BITS // m), {}

    def lookup(unit):
        value = held.get(unit)
        if value is None:
            where = positions.get(unit)
            if where is None:
                return 0
            if isinstance(where, list):
                bits = bytearray(width)
                for i in where:
                    bits[i >> 3] |= 1 << (i & 7)
                value = int.from_bytes(bits, "little")
            else:
                value = 1 << where
            if len(held) >= capacity:
                del held[next(iter(held))]  # oldest first
            held[unit] = value
        return value
    return lookup


def _distance_row(reference: Sequence, prediction: Sequence) -> list[int]:
    """Last row of the unit-cost edit-distance table: D[len(reference)][j] for every prefix
    prediction[:j]. Shared by metrics and alignment.

    Bit-parallel form of the same recurrence (Hyyrö 2003, global distance): one column of
    vertical differences is a Python int with one bit per reference unit, so a column costs a
    few integer operations instead of len(reference) Python steps. The values are exactly those
    of the textbook DP (`_distance_row_reference`, kept for the equivalence tests). Working
    memory is bounded: a few integers of len(reference) bits plus `_match_masks`.
    """
    m = len(reference)
    if not m:
        return list(range(len(prediction) + 1))
    try:
        match = _match_masks(reference, prediction)
    except TypeError:  # unhashable units: only the textbook recurrence can compare them
        return _distance_row_reference(reference, prediction)
    mask, last = (1 << m) - 1, 1 << (m - 1)
    vp, vn, score, row = mask, 0, m, [m]
    for unit in prediction:
        x = match(unit) | vn
        d0 = (((x & vp) + vp) ^ vp) | x
        hp = vn | (~(d0 | vp) & mask)
        hn = d0 & vp
        if hp & last:
            score += 1
        elif hn & last:
            score -= 1
        hp = ((hp << 1) | 1) & mask
        hn = (hn << 1) & mask
        vp = hn | (~(d0 | hp) & mask)
        vn = hp & d0
        row.append(score)
    return row


def _distance_row_reference(reference: Sequence, prediction: Sequence) -> list[int]:
    """Textbook O(n·m) recurrence; the specification `_distance_row` must reproduce."""
    previous = list(range(len(prediction) + 1))
    for i, left in enumerate(reference, 1):
        current = [i]
        for j, right in enumerate(prediction, 1):
            current.append(min(current[-1] + 1, previous[j] + 1, previous[j - 1] + (left != right)))
        previous = current
    return previous


def _edit_script(reference: Sequence, prediction: Sequence, ref_offset, pred_offset, script):
    """Append an optimal Hirschberg alignment (linear DP space) to ``script``: two integers per
    error, the positions in the reference and in the prediction, -1 where a unit is missing.
    Ties use the leftmost split, then diagonal, deletion, insertion.
    """
    prefix, limit = 0, min(len(reference), len(prediction))
    while prefix < limit and reference[prefix] == prediction[prefix]:
        prefix += 1
    reference, prediction = reference[prefix:], prediction[prefix:]
    ref_offset, pred_offset = ref_offset + prefix, pred_offset + prefix
    suffix, limit = 0, limit - prefix
    while suffix < limit and reference[-suffix - 1] == prediction[-suffix - 1]:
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
            if (
                i
                and j
                and rows[i][j] == rows[i - 1][j - 1] + (reference[i - 1] != prediction[j - 1])
            ):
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
    left = _distance_row(reference[:middle], prediction)
    right = _distance_row(reference[middle:][::-1], prediction[::-1])
    costs = [a + b for a, b in zip(left, reversed(right))]  # left[j] + right[len(prediction) - j]
    split = costs.index(min(costs))  # leftmost minimum
    del left, right
    _edit_script(reference[:middle], prediction[:split], ref_offset, pred_offset, script)
    _edit_script(reference[middle:], prediction[split:], ref_offset + middle, pred_offset + split, script)


class ErrorEvents:
    """The error events of one alignment, in order. It holds two integers per event; the event
    dictionaries (roughly 400 bytes each) exist one at a time, while something iterates."""
    __slots__ = ("reference", "prediction", "ref_offset", "pred_offset", "level", "script")

    def __init__(self, reference: Sequence, prediction: Sequence, ref_offset=0, pred_offset=0, level=None):
        self.reference, self.prediction, self.level = reference, prediction, level
        self.ref_offset, self.pred_offset, self.script = ref_offset, pred_offset, array("q")
        _edit_script(reference, prediction, 0, 0, self.script)

    def __len__(self):
        return len(self.script) // 2

    def __iter__(self):
        level = {"error_level": self.level} if self.level else {}
        positions = iter(self.script)
        for i, j in zip(positions, positions):
            yield dict(
                **level,
                error_type="insertion" if i < 0 else "deletion" if j < 0 else "substitution",
                ground_truth_unit=self.reference[i] if i >= 0 else None,
                ocr_unit=self.prediction[j] if j >= 0 else None,
                ground_truth_position=self.ref_offset + i if i >= 0 else None,
                ocr_position=self.pred_offset + j if j >= 0 else None,
            )


def align_errors(
    reference: Sequence, prediction: Sequence, ref_offset=0, pred_offset=0
) -> list[dict]:
    """Optimal alignment. Positions are zero-based normalized code-point/token offsets; missing
    units have null positions."""
    return list(ErrorEvents(reference, prediction, ref_offset, pred_offset))


def error_events(prediction: str, ground_truth: str, levels=("char", "word")) -> list[ErrorEvents]:
    """Aligned error events per level, character level first."""
    reference, predicted = normalize_text(ground_truth), normalize_text(prediction)
    units = {
        "char": lambda: (character_text(reference), character_text(predicted)),
        "word": lambda: (tokenize_words(reference), tokenize_words(predicted)),
    }
    return [ErrorEvents(*units[level](), level=level) for level in ("char", "word") if level in levels]


def error_breakdown(prediction: str, ground_truth: str, levels=("char", "word")) -> list[dict]:
    """Aligned error events per level. `levels` only skips work: the events of a level are the
    same whether or not the other level is computed."""
    return [event for events in error_events(prediction, ground_truth, levels) for event in events]


def whitespace_tokenizer(text: str) -> list[str]:
    """MVP tokenization: Thai words without spaces stay in one token. Prefer CER for Thai."""
    return text.split()


def calculate_metrics(prediction: str, ground_truth: str, tokenizer=tokenize_words) -> dict:
    prediction = normalize_text(prediction)
    reference = normalize_text(ground_truth)
    reference_words, predicted_words = tokenizer(reference), tokenizer(prediction)
    return {
        "cer": calculate_cer(reference, prediction),
        "wer": levenshtein(reference_words, predicted_words) / len(reference_words)
        if reference_words
        else (0.0 if not predicted_words else 1.0),
        "exact_match": is_exact_match(reference, prediction),
    }
