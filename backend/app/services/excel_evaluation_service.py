"""Single-sheet server-authoritative evaluation export. No database writes."""

import io
import re
from datetime import datetime, timedelta, timezone

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from app.core.errors import AppError
from app.services import evaluation_sheet
from app.services.evaluation_insights_service import EvaluationInsightsService


class ExcelEvaluationService:
    def __init__(self, session):
        self.insights = EvaluationInsightsService(session)

    def report(self, case_id, selection):
        return self.insights.report(case_id, export=True, selection=selection, details=False)

    def export(self, case_id, selection):
        report = self.report(case_id, selection)
        if not evaluation_sheet.exportable(report):
            raise AppError(evaluation_sheet.NOT_EXPORTABLE, 409)
        return self.workbook(report)

    def preview(self, case_id, selection):
        """The content of export() for the screen. Unlike the file it also opens while some
        results are outdated or unconfirmed: those rows carry their state and no score."""
        return evaluation_sheet.preview(self.report(case_id, selection), selection.revision)

    @staticmethod
    def workbook(report):
        workbook = Workbook()
        sheet = workbook.active
        sheet.title = "ผลการประเมิน OCR"
        widths = [18, 48, 30, 48, 12, 12, 14, 64, 12, 12, 16, 16, 24, 38]
        for index, width in enumerate(widths, 1):
            sheet.column_dimensions[get_column_letter(index)].width = width
        text_bytes = 0

        def row(values, header=False):
            nonlocal text_bytes
            if sheet.max_row > 10_000:
                raise AppError("Excel มีข้อมูลมากเกินไป กรุณาใช้ ZIP", 413)
            values = values or [None]
            index = sheet.max_row + 1 if sheet["A1"].value is not None else 1
            height = 22
            for column, value in enumerate(values, 1):
                if isinstance(value, str):
                    text_bytes += len(value.encode("utf-8"))
                    if len(value.encode("utf-16-le")) // 2 > 32767 or text_bytes > 16 * 1024 * 1024:
                        raise AppError("ข้อความเกินขีดจำกัด Excel กรุณาใช้ ZIP โดยไม่มีการตัดข้อความ", 413)
                    if re.search(r"[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]", value):
                        raise AppError("ข้อความมีอักขระที่ Excel ไม่รองรับ กรุณาใช้ ZIP", 422)
                cell = sheet.cell(index, column, value)
                if isinstance(value, str):
                    cell.data_type = "s"
                    lines = sum(
                        max(1, (len(line) + int(widths[column - 1]) - 1) // int(widths[column - 1]))
                        for line in value.split("\n")
                    )
                    height = max(height, min(409, lines * 17 + 8))
                cell.alignment = Alignment(vertical="top", wrap_text=True)
                cell.font = Font(
                    name="Tahoma", size=11, bold=header, color="FFFFFF" if header else "172554"
                )
                if header:
                    cell.fill = PatternFill("solid", fgColor="1E40AF")
            sheet.row_dimensions[index].height = height
            return index

        def section(title):
            index = row([title], header=True)
            sheet.merge_cells(start_row=index, start_column=1, end_row=index, end_column=14)

        section(evaluation_sheet.SHEET_TITLE)
        for pair in evaluation_sheet.metadata_before_date(report):
            row(pair)
        date_row = row(
            ["วันที่ส่งออก", datetime.now(timezone(timedelta(hours=7))).replace(tzinfo=None)]
        )
        sheet.cell(date_row, 2).number_format = "dd/mm/yyyy hh:mm"
        for pair in evaluation_sheet.metadata_after_date(report):
            row(pair)

        def table(columns, rows):
            header = row([label for label, _ in columns], header=True)
            percents = [n for n, (_, kind) in enumerate(columns, 1) if kind == "percent"]
            for values in rows:
                index = row(values)
                for column in percents:
                    sheet.cell(index, column).number_format = "0.00%"
            return header

        section(evaluation_sheet.DETAIL_TITLE)
        # Scroll the entire worksheet together, without fixed rows/columns.
        sheet.freeze_panes = None
        detail_header = table(evaluation_sheet.DETAIL_COLUMNS, evaluation_sheet.detail_rows(report))
        sheet.auto_filter.ref = f"A{detail_header}:N{sheet.max_row}"
        row([])
        section(evaluation_sheet.SUMMARY_TITLE)
        table(evaluation_sheet.SUMMARY_COLUMNS, evaluation_sheet.summary_rows(report))
        output = io.BytesIO()
        workbook.save(output)
        if output.tell() > 16 * 1024 * 1024:
            raise AppError("ไฟล์ Excel ใหญ่เกินไป กรุณาใช้ ZIP", 413)
        return output.getvalue()
