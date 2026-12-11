from functools import partial
from itertools import zip_longest

from app.services.field_service import compact_comparison, compare_field


class LineEvaluations:
    """Original lines paired by position, without dropping blanks or extra lines; every iteration
    compares one pair at a time."""
    __slots__ = ("prediction", "reference", "compare")

    def __init__(self, prediction, reference, compare):
        self.prediction, self.reference, self.compare = prediction, reference, compare

    def __iter__(self):
        def lines(text):
            return (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")

        for predicted, expected in zip_longest(lines(self.prediction), lines(self.reference), fillvalue=""):
            yield {key: value for key, value in self.compare(predicted, expected).items() if key != "events"}


def line_evaluations(prediction, reference, *, detail=False, rows=list):
    """``rows`` as in ``field_service.comparison_view``."""
    return rows(LineEvaluations(prediction, reference, partial(compare_field, rows=rows) if detail else compact_comparison))
