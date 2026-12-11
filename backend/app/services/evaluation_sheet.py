"""The one content of the evaluation report, shared by the Excel file and the on-screen preview.

Takes EvaluationInsightsService.report(..., export=True) and returns plain rows. Neither the
workbook nor the browser derives a value of its own: both only format what is here.
"""

from app.services.thai_error_explanations import STATE_LABELS

SHEET_TITLE = "OCRLab — ผลการประเมิน OCR"
DETAIL_TITLE = "ข้อความจริงและผล OCR ตาม Field / เอกสาร"
SUMMARY_TITLE = "สรุปผลการประเมิน OCR"
NOTE = "CER = ข้อผิดพลาดระดับอักขระ; WER = ข้อผิดพลาดระดับคำ; นับเฉพาะส่วนที่ประเมินสำเร็จ"
NOT_EXPORTABLE = "ข้อความจริงหรือผลประเมินยังไม่พร้อม กรุณายืนยันและโหลดผลใหม่ก่อนส่งออก Excel"
# 0 = Evaluation Contract v2 scored with the superseded scoring revision 1 (one edit distance over
# the joined text). It is reported as stored and labelled, never shown as a current v2 score.
CONTRACT_LABELS = {0: "v2 สูตรเดิม (revision 1) — ต้องคำนวณใหม่", 1: "v1", 2: "v2"}
UNREADY_STATES = {"outdated", "no_confirmed_gt", "alignment_unavailable"}

# (heading, kind); kind says how to show the value: text, count, percent, flag.
DETAIL_COLUMNS = (
    ("Field", "text"),
    ("ข้อความจริง (Ground Truth)", "text"),
    ("Pipeline", "text"),
    ("ข้อความที่ OCR อ่านได้", "text"),
    ("อ่านผิด", "count"),
    ("อ่านเกิน", "count"),
    ("อ่านขาดหาย", "count"),
    ("รายละเอียดข้อผิดพลาด", "text"),
    ("CER (%)", "percent"),
    ("WER (%)", "percent"),
    ("Exact Match", "flag"),
    ("Confidence", "percent"),
    ("สถานะ", "text"),
    ("ผล OCR ID", "text"),
)
SUMMARY_COLUMNS = (
    ("Pipeline", "text"),
    ("CER (%)", "percent"),
    ("WER (%)", "percent"),
    ("อ่านผิด", "count"),
    ("อ่านเกิน", "count"),
    ("อ่านขาดหาย", "count"),
    ("ข้อผิดพลาดรวม", "count"),
    ("สถานะการประเมิน", "text"),
    ("Field สำเร็จ", "count"),
    ("Field ทั้งหมด", "count"),
    ("Exact Match", "flag"),
    ("Confidence", "percent"),
    ("สถานะ Pipeline", "text"),
    ("Evaluation Contract", "text"),
)


def contract_label(version):
    return CONTRACT_LABELS.get(version, f"v{version}")


def exportable(report):
    return not any(s["state"] in UNREADY_STATES for run in report["pipelines"] for s in run["scopes"])


def metadata_before_date(report):
    return [
        ("ชื่อเอกสาร", report["filename"]),
        ("Test Case ID", report["test_case_id"]),
        ("หมายเลขหน้า", report["page_number"] or 1),
        ("โหมดการประเมิน", "ราย Field" if report["evaluation_mode"] == "per_field" else "ทั้งเอกสาร"),
    ]


def metadata_after_date(report):
    """(label, value) or (label, value, note): the note is the third cell of its row."""
    versions = report.get("contract_versions") or [1]
    rows = [
        ("จำนวน Pipeline", len(report["pipelines"])),
        # In the next cell of the rules row, so no existing row moves.
        ("กติกาการประเมิน", report["rules_version"],
         "Evaluation Contract " + " และ ".join(contract_label(v) for v in versions)
         + (" — ผลต่างสัญญากัน ห้ามนำมาเฉลี่ยรวม" if len(versions) > 1 else "")),
    ]
    if 2 in versions:
        rows.append(("Evaluation Contract v2", "คะแนนรวม = ผลรวมข้อผิดพลาดของทุกกลุ่ม correspondence ÷ จำนวนอักขระ (หรือคำ) "
                     "ของ Ground Truth; บรรทัดที่ขาดนับเป็นอ่านขาดหาย ข้อความเกินนับเป็นอ่านเกิน ไม่หักล้างกันข้ามกลุ่ม"))
    return [*rows, ("หมายเหตุ", NOTE)]


def _key(scope):
    return scope["global_field_id"] or scope["field_id"] or "document"


def detail_rows(report):
    """Field by Field, in report order; within a Field, one row per Pipeline."""
    scopes = [{_key(s): s for s in reversed(run["scopes"])} for run in report["pipelines"]]
    keys = dict.fromkeys(_key(s) for run in report["pipelines"] for s in run["scopes"])
    for key in keys:
        for run, by_key in zip(report["pipelines"], scopes):
            scope = by_key.get(key)
            if scope is None:
                continue
            ready = scope["state"] == "ready"
            counts, metrics = scope["statistics"] or {}, scope["metrics"] or {}
            yield [
                f"Field {scope['field_index']}" if scope["field_index"] else "ทั้งเอกสาร",
                scope.get("confirmed_ground_truth"),
                run["pipeline_name"],
                scope.get("ocr_text"),
                counts.get("substitution") if ready else None,
                counts.get("insertion") if ready else None,
                counts.get("deletion") if ready else None,
                "\n".join(scope.get("explanations", []))
                if ready
                else STATE_LABELS.get(scope["state"], "ยังไม่ประเมิน"),
                metrics.get("cer"),
                metrics.get("wer"),
                metrics.get("exact_match"),
                scope.get("confidence", run["confidence"]),
                STATE_LABELS.get(scope["state"], scope["state"]),
                run["run_id"],
            ]


def summary_rows(report):
    for run in report["pipelines"]:
        evaluated = run["evaluated_scopes"] > 0
        totals, metrics = run["statistics"], run["metrics"]
        yield [
            run["pipeline_name"],
            metrics["cer"],
            metrics["wer"],
            totals["substitution"] if evaluated else None,
            totals["insertion"] if evaluated else None,
            totals["deletion"] if evaluated else None,
            totals["character_edits"] if evaluated else None,
            "ครบ"
            if run["evaluation_status"] == "complete"
            else "บางส่วน (Partial)"
            if evaluated
            else "ยังไม่ประเมิน",
            run["evaluated_scopes"],
            run["total_scopes"],
            metrics["exact_match"],
            run["confidence"],
            run["status"],
            contract_label(run.get("contract_version", 1)),
        ]


def preview(report, revision):
    """JSON for the on-screen preview. ``revision`` is when the evaluated data last changed."""
    def table(title, columns, rows):
        return {"title": title, "columns": [{"label": label, "kind": kind} for label, kind in columns],
                "rows": list(rows)}

    ready = exportable(report)
    return {
        "title": SHEET_TITLE,
        "revision": revision.isoformat(),
        "metadata": [dict(zip(("label", "value", "note"), row))
                     for row in metadata_before_date(report) + metadata_after_date(report)],
        "exportable": ready,
        "export_notice": None if ready else NOT_EXPORTABLE,
        "detail": table(DETAIL_TITLE, DETAIL_COLUMNS, detail_rows(report)),
        "summary": table(SUMMARY_TITLE, SUMMARY_COLUMNS, summary_rows(report)),
    }
