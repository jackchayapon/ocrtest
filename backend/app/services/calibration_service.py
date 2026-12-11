"""REQ-12: OCR confidence versus independently measured correctness. A read-only analysis.

What the stored confidences are (see app/pipelines/normalizers.py and integrations/external_ocr.py):
- Field level (``OCRField.confidence``): the mean of the line *recognition* scores the pipeline
  returned for that Field's crop (PaddleOCR ``rec_score``, or the score an external provider
  reports at its configured path). Detection scores are stored per box but never aggregated.
- Result level (``PipelineRun.confidence``): the same kind of mean over a whole result (a whole
  document, or a legacy single-ROI test).
- No pipeline returns character or word confidences, and none declares its score to be a
  calibrated probability. So ECE and Brier score are not computed: they would read a heuristic
  score as a probability. Reliability bins are shown as description only.

Populations are never mixed: one population is one pipeline x one unit of observation x one
document type, inside one Evaluation Contract cohort (the request picks the cohort). Samples come
from the same eligible, latest, scored results as every other analytics page.

The unit of observation is what one sample is (``UNITS``). A score and its correctness mean
different things for a cropped Field, for a whole page sent as one Field, for a whole document and
for a legacy single ROI: the amount of text differs, so does how often "everything right" is
reached. They used to share the two "levels" (field / result); a bin then mixed units of different
difficulty. The level is still reported and can still be filtered, but never defines a population.
Remaining difference inside "document": a whole-document result of a multi-Field layout (several
crops) and of a full page (one request) are both one document against its whole Ground Truth.

Nothing here approves a result or changes Ground Truth; it only reads.
"""
import hashlib
import math
from collections import defaultdict

from app.schemas.contracts import BenchmarkFilters
from app.services.full_image_alignment import is_full_image
from app.services.matrix_service import MatrixService

BINS = 10
GRID = [round(i / 20, 2) for i in range(21)]  # thresholds 0.00, 0.05, ..., 1.00 for risk-coverage
MIN_SAMPLES = 100       # samples with a confidence before any pattern is called established
MIN_PER_CLASS = 10      # correct and incorrect samples each
MIN_SPLIT = 50          # samples in each held-out half before a threshold policy is evaluated

LEVELS = {
    "field": "คะแนน recognition ของ Field (ค่าเฉลี่ยคะแนนบรรทัดที่ pipeline ส่งมา)",
    "result": "คะแนนของผลทั้งชุด (ค่าเฉลี่ยคะแนนบรรทัดทั้งเอกสารหรือทั้ง ROI)",
}


# unit -> (confidence level, what one sample is)
UNITS = {
    "field": ("field", "1 ตัวอย่าง = 1 Field ที่ครอปจากเอกสาร"),
    "full_image_field": ("field", "1 ตัวอย่าง = 1 หน้าที่ส่งเป็น Field เดียว (ส่งรูปเต็ม)"),
    "document": ("result", "1 ตัวอย่าง = ผลทั้งเอกสารของ 1 ชุดทดสอบ"),
    "roi": ("result", "1 ตัวอย่าง = ROI เดียวของ 1 ชุดทดสอบแบบเดิม"),
}


def unit_of(case):
    """What one calibration sample of this test case is."""
    if case.workflow == "global":
        if case.evaluation_mode == "per_field":
            return "full_image_field" if is_full_image(case) else "field"
        return "document"
    return "roi" if case.roi else "document"


def usable(confidence):
    """"ok", or why a stored confidence is not a sample: nothing is repaired or invented."""
    if confidence is None:
        return "missing"
    if isinstance(confidence, bool) or not isinstance(confidence, (int, float)) or not math.isfinite(confidence):
        return "invalid"
    return "ok" if 0 <= confidence <= 1 else "invalid"


def is_correct(evaluation, definition, max_cer):
    """Correctness from the stored evaluation (same normalization as the evaluation contract)."""
    cer = evaluation.get("cer")
    if cer is None:
        return None
    if definition == "exact":
        exact = evaluation.get("exact_match")
        return bool(exact) if isinstance(exact, bool) else cer == 0
    return cer <= max_cer


def held_out_half(test_case_id):
    """Stable split by test case: one document never lands in both halves."""
    return hashlib.sha256(test_case_id.encode()).digest()[0] % 2


def quadrants(samples, threshold):
    q = {"hc_correct": 0, "hc_incorrect": 0, "lc_correct": 0, "lc_incorrect": 0}
    for confidence, correct, _ in samples:
        q[("hc_" if confidence >= threshold else "lc_") + ("correct" if correct else "incorrect")] += 1
    return q


def risk_at(samples, threshold):
    accepted = [correct for confidence, correct, _ in samples if confidence >= threshold]
    return len(accepted), (sum(not c for c in accepted) / len(accepted) if accepted else None)


def bins(samples):
    groups = defaultdict(list)
    for confidence, correct, _ in samples:
        groups[min(int(confidence * BINS), BINS - 1)].append((confidence, correct))
    out = []
    for index in range(BINS):
        items = groups.get(index, [])
        out.append({
            "lower": index / BINS, "upper": (index + 1) / BINS, "count": len(items),
            "mean_confidence": sum(c for c, _ in items) / len(items) if items else None,
            "accuracy": sum(ok for _, ok in items) / len(items) if items else None,
        })
    return out


def policy(samples, target_risk):
    """Pick the lowest grid threshold whose risk on the selection half is within the target,
    then report what that threshold does on the other half only."""
    selection = [s for s in samples if s[2] == 0]
    evaluation = [s for s in samples if s[2] == 1]
    result = {"target_risk": target_risk, "selection_count": len(selection), "evaluation_count": len(evaluation),
              "threshold": None, "evaluation_coverage": None, "evaluation_risk": None, "evaluation_accepted": None}
    if len(selection) < MIN_SPLIT or len(evaluation) < MIN_SPLIT:
        result["reason"] = f"ต้องมีอย่างน้อย {MIN_SPLIT} ตัวอย่างในแต่ละครึ่ง"
        return result
    for threshold in GRID:
        accepted, risk = risk_at(selection, threshold)
        if accepted and risk is not None and risk <= target_risk:
            result["threshold"] = threshold
            break
    if result["threshold"] is None:
        result["reason"] = "ไม่มีเกณฑ์ใดที่ความเสี่ยงในครึ่งเลือกเกณฑ์ไม่เกินเป้าหมาย"
        return result
    accepted, risk = risk_at(evaluation, result["threshold"])
    result.update(evaluation_accepted=accepted, evaluation_coverage=accepted / len(evaluation), evaluation_risk=risk)
    return result


def analyse(samples, unavailable, threshold, target_risk):
    n = len(samples)
    correct = sum(ok for _, ok, _ in samples)
    q = quadrants(samples, threshold)
    accepted = q["hc_correct"] + q["hc_incorrect"]
    reasons = []
    if n < MIN_SAMPLES:
        reasons.append(f"มีตัวอย่างที่มีคะแนน {n} รายการ (ต้องมีอย่างน้อย {MIN_SAMPLES})")
    if correct < MIN_PER_CLASS or n - correct < MIN_PER_CLASS:
        reasons.append(f"ต้องมีทั้งตัวอย่างถูกและผิดอย่างละอย่างน้อย {MIN_PER_CLASS} รายการ")
    return {
        "samples": n + unavailable, "with_confidence": n, "without_confidence": unavailable,
        "correct": correct, "incorrect": n - correct,
        "mean_confidence": sum(c for c, _, _ in samples) / n if n else None,
        "accuracy": correct / n if n else None,
        "quadrants": q,
        "auto_accepted": accepted,
        "high_confidence_error_rate": q["hc_incorrect"] / accepted if accepted else None,
        "review_workload": q["lc_correct"] + q["lc_incorrect"],
        "review_coverage": (q["lc_correct"] + q["lc_incorrect"]) / n if n else None,
        "bins": bins(samples),
        "risk_coverage": [{"threshold": t, "accepted": a, "coverage": a / n if n else None, "risk": r}
                          for t in GRID for a, r in [risk_at(samples, t)]],
        "established": not reasons,
        "not_established_reasons": reasons,
        "held_out_policy": policy(samples, target_risk) if target_risk is not None else None,
    }


class CalibrationService:
    def __init__(self, session):
        self.session = session

    def report(self, filters, *, threshold, definition, max_cer, target_risk):
        service = MatrixService(self.session, filters.contract_version)
        cases = service.repository.cases(
            BenchmarkFilters(pipeline=filters.pipeline, category=filters.category,
                             document_type_id=filters.document_type_id),
            analytics=True, confidences=True)
        populations = defaultdict(lambda: {"samples": [], "missing": 0, "invalid": 0, "names": set()})
        for case, run in service.latest(cases, filters.pipeline):
            if service.cohort_evaluation(case, run) is None:
                continue
            doc_type = case.document.document_type_id if case.document else None
            half = held_out_half(case.id)
            unit = unit_of(case)
            level = UNITS[unit][0]
            if level == "field":
                items = [(f.confidence, f.evaluation) for f in run.fields if f.confirmed_at and f.evaluation]
            else:
                metric = next((m for m in run.metric_records if m.text_kind == "final"), None)
                items = [(run.confidence, {"cer": metric.cer, "exact_match": metric.exact_match})]
            if (filters.level and level != filters.level) or (filters.unit and unit != filters.unit):
                continue
            population = populations[(run.pipeline_id, level, unit, doc_type)]
            population["names"].add(run.pipeline_name or run.pipeline_id)
            for confidence, evaluation in items:
                correct = is_correct(evaluation, definition, max_cer)
                if correct is None:
                    continue
                state = usable(confidence)
                if state == "ok":
                    population["samples"].append((confidence, correct, half))
                else:
                    population[state] += 1
        items = []
        for (pipeline_id, level, unit, doc_type), population in sorted(populations.items(), key=lambda kv: tuple(v or "" for v in kv[0])):
            items.append({
                "pipeline_id": pipeline_id, "pipeline_name": sorted(population["names"])[0],
                "level": level, "confidence_kind": LEVELS[level], "unit": unit, "unit_label": UNITS[unit][1],
                "document_type_id": doc_type,
                **analyse(population["samples"], population["missing"] + population["invalid"], threshold, target_risk),
                # Why a sample has no usable score: not sent, or not a number in [0, 1].
                "without_confidence_reasons": {"missing": population["missing"], "invalid": population["invalid"]},
            })
        return {
            "contract_version": filters.contract_version,
            "threshold": threshold, "correctness": {"definition": definition, "max_cer": max_cer if definition == "cer_at_most" else None},
            "probabilistic": False,
            "calibration_metrics_note": "ไม่คำนวณ ECE/Brier: ไม่มี pipeline ใดระบุว่าคะแนนเป็นความน่าจะเป็นที่ calibrate แล้ว",
            "minimums": {"samples": MIN_SAMPLES, "per_class": MIN_PER_CLASS, "per_half": MIN_SPLIT},
            "units": {unit: {"level": level, "label": label} for unit, (level, label) in UNITS.items()},
            "populations": items,
        }
