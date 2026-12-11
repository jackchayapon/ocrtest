from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request, Response

from app.api.dependencies import CaseServiceDep, RepoDep, SessionDep
from app.core.errors import AppError
from app.schemas.contracts import (
    BenchmarkFilters,
    BulkCases,
    CategoriesUpdate,
    EvaluationMode,
    FieldCheck,
    GlobalEvaluation,
    GlobalGroundTruth,
    GlobalGroundTruthBatch,
    GlobalLayoutUpdate,
    GroundTruthUpdate,
    ROIUpdate,
    RunRequest,
    TestCaseCreate,
    TestCaseUpdate,
)
from app.schemas.evaluation_export import ExcelEvaluationSelection
from app.schemas.spatial_comparison import SpatialComparison
from app.services.evaluation_insights_service import EvaluationInsightsService
from app.services.evaluation_snapshot import run_alignment
from app.services.excel_evaluation_service import ExcelEvaluationService
from app.services.field_service import FieldService
from app.services.global_layout_service import GlobalLayoutService
from app.services.json_response import bounded_json_response
from app.services.ocr_jobs import ensure_not_running, has_active_jobs
from app.services.serializers import detailed_runs, field_json, run_json, test_case_json
from app.services.spatial_comparison import compare_spatial

router = APIRouter(prefix="/test-cases")


@router.post("/{case_id}/spatial-comparison")
def spatial_comparison(case_id: UUID, data: SpatialComparison, repository: RepoDep):
    return bounded_json_response(compare_spatial(repository.test_case(str(case_id)), data))


@router.put("/{case_id}/full-image-alignment")
def confirm_alignment(case_id: UUID, data: SpatialComparison, repository: RepoDep):
    from app.services.full_image_alignment import initial_references, save_alignment
    case = repository.test_case(str(case_id), for_update=True)
    ensure_not_running(repository.session, case.id)
    expected = initial_references(case, repository.session)["references"]
    if [r.model_dump() for r in data.references] != expected:
        raise AppError("GT is fixed. Reload the check and swap Pipeline Field IDs only", 409)
    save_alignment(case, data)
    return bounded_json_response(test_case_json(repository.save(case), detail=True))


@router.get("/{case_id}/full-image-alignment")
def alignment_references(case_id: UUID, repository: RepoDep):
    from app.services.full_image_alignment import initial_references
    return bounded_json_response(initial_references(repository.test_case(str(case_id)), repository.session))


@router.get("/{case_id}/alignment-review")
def alignment_review(case_id: UUID, repository: RepoDep):
    from app.services.full_image_alignment import review_alignments
    return bounded_json_response(review_alignments(repository.test_case(str(case_id)), repository.session))


@router.delete("/{case_id}/full-image-alignment/{run_id}")
def clear_alignment(case_id: UUID, run_id: UUID, repository: RepoDep):
    case = repository.test_case(str(case_id), for_update=True)
    ensure_not_running(repository.session, case.id)
    case.full_image_alignment = {k: v for k, v in (case.full_image_alignment or {}).items() if k != str(run_id)}
    for run in case.runs:
        if str(run.id) == str(run_id):
            run.document_evaluation = None
            run.metric_records.clear()
            for field in run.fields:
                field.evaluation = None
                field.confirmed_at = None
    return bounded_json_response(test_case_json(repository.save(case), detail=True))


@router.post("/bulk-delete")
async def bulk_delete(data: BulkCases, service: CaseServiceDep, request: Request):
    ids = [str(i) for i in data.test_case_ids]
    if has_active_jobs(service.repository.session, ids):
        raise AppError("An OCR job is active for a selected test case", 409)
    async with request.app.state.ocr_lock:
        return service.bulk_delete([str(i) for i in data.test_case_ids])


def detail_with_source(record, request):
    """V-09: a page that opens one test case learns whether its stored source still exists (one
    local stat), so it can disable OCR that cannot run. Lists never probe storage."""
    data = test_case_json(record, detail=True)
    data["source_available"] = bool(record.document) and request.app.state.storage.exists(record.document.storage_key)
    return bounded_json_response(data)


@router.get("/{case_id}/global-fields")
def global_layout(case_id: UUID, repository: RepoDep, request: Request):
    return detail_with_source(repository.test_case(str(case_id)), request)


@router.put("/{case_id}/global-fields")
def save_layout(case_id: UUID, data: GlobalLayoutUpdate, service: CaseServiceDep):
    return bounded_json_response(test_case_json(GlobalLayoutService(service).layout(str(case_id), data)))


@router.put("/{case_id}/global-fields/{field_id}/ground-truth")
def global_gt(case_id: UUID, field_id: UUID, data: GlobalGroundTruth, service: CaseServiceDep):
    return bounded_json_response(test_case_json(GlobalLayoutService(service).save_gt(str(case_id), str(field_id), data)))


@router.put("/{case_id}/evaluation-mode")
def global_mode(case_id: UUID, data: EvaluationMode, service: CaseServiceDep):
    return bounded_json_response(test_case_json(GlobalLayoutService(service).mode(str(case_id), data.mode)))


@router.put("/{case_id}/global-ground-truth")
def global_gt_batch(case_id: UUID, data: GlobalGroundTruthBatch, service: CaseServiceDep):
    return bounded_json_response(test_case_json(GlobalLayoutService(service).save_gt_batch(str(case_id), data)))


@router.post("/{case_id}/evaluate")
def evaluate_global(case_id: UUID, data: GlobalEvaluation, service: CaseServiceDep):
    return bounded_json_response(test_case_json(GlobalLayoutService(service).evaluate(str(case_id), data), detail=True))


@router.post("", status_code=201)
def create_test_case(data: TestCaseCreate, service: CaseServiceDep):
    return test_case_json(service.create(data))


@router.get("")
def list_test_cases(
    repository: RepoDep,
    filters: Annotated[BenchmarkFilters, Depends()],
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
):
    return [test_case_json(record) for record in repository.cases(filters, limit, offset)]


@router.get("/{case_id}")
def get_test_case(case_id: UUID, repository: RepoDep, request: Request):
    return detail_with_source(repository.test_case(str(case_id)), request)


@router.put("/{case_id}")
def update_test_case(case_id: UUID, data: TestCaseUpdate, service: CaseServiceDep):
    return bounded_json_response(test_case_json(service.update(str(case_id), data)))


@router.put("/{case_id}/ground-truth")
def save_ground_truth(case_id: UUID, data: GroundTruthUpdate, service: CaseServiceDep):
    return bounded_json_response(test_case_json(service.ground_truth(str(case_id), data)))


@router.put("/{case_id}/roi")
def update_roi(case_id: UUID, data: ROIUpdate, service: CaseServiceDep):
    return bounded_json_response(test_case_json(service.update(str(case_id), TestCaseUpdate(roi=data.roi, roi_source=data.roi_source))))


@router.get("/{case_id}/runs/{run_id}/fields")
def fields(case_id: UUID, run_id: UUID, session: SessionDep):
    run = FieldService(session).repository.run(str(case_id), str(run_id))
    aligned = any((field.evaluation or {}).get("alignment_applied") for field in run.fields)
    alignment = run_alignment(run.test_case.full_image_alignment, run.id) if aligned else None
    return [field_json(field, detail=True, alignment=alignment) for field in run.fields]


@router.post("/{case_id}/runs/{run_id}/fields/{field_id}/check")
def check_field(case_id: UUID, run_id: UUID, field_id: UUID, data: FieldCheck, session: SessionDep):
    return FieldService(session).check(str(case_id), str(run_id), str(field_id), data.ground_truth_raw)


@router.put("/{case_id}/runs/{run_id}/fields/{field_id}/ground-truth")
def field_ground_truth(case_id: UUID, run_id: UUID, field_id: UUID, data: GroundTruthUpdate, session: SessionDep):
    return field_json(FieldService(session).update(str(case_id), str(run_id), str(field_id), data), detail=True)


@router.put("/{case_id}/categories")
def update_categories(case_id: UUID, data: CategoriesUpdate, service: CaseServiceDep):
    return bounded_json_response(test_case_json(
        service.update(str(case_id), TestCaseUpdate(category_codes=data.category_codes))
    ))


@router.post("/{case_id}/run")
async def run_test_case(case_id: UUID, data: RunRequest, service: CaseServiceDep, request: Request):
    async with request.app.state.ocr_lock:
        ensure_not_running(service.repository.session, str(case_id))
        return {
            "test_case_id": str(case_id),
            "runs": [run_json(run) for run in await service.run(str(case_id), data.pipelines)],
        }


@router.delete("/{case_id}", status_code=204)
async def delete_test_case(case_id: UUID, service: CaseServiceDep, request: Request):
    if has_active_jobs(service.repository.session, [str(case_id)]):
        raise AppError("An OCR job is active for this test case", 409)
    async with request.app.state.ocr_lock:
        service.delete(str(case_id))
    return Response(status_code=204)


@router.get("/{case_id}/results")
def get_results(case_id: UUID, repository: RepoDep):
    return bounded_json_response({
        "test_case_id": str(case_id),
        "runs": detailed_runs([run for run in repository.test_case(str(case_id)).runs if not run.archived]),
    })


@router.get("/{case_id}/error-summary")
def error_summary(case_id: UUID, session: SessionDep,
                  pipeline_id: str = Query(min_length=1, max_length=50),
                  field_id: UUID | None = None,
                  mode: Literal["per_field", "whole_document"] | None = None,
                  character: str | None = Query(default=None, min_length=1, max_length=1)):
    return EvaluationInsightsService(session).report(str(case_id), pipeline_id,
        str(field_id) if field_id else None, mode, character)


@router.get("/{case_id}/evaluation-report")
def evaluation_report(case_id: UUID, session: SessionDep,
                      mode: Literal["per_field", "whole_document"] | None = None):
    payload = EvaluationInsightsService(session).export(str(case_id), mode)
    return Response(payload, media_type="application/zip", headers={
        "Content-Disposition": f'attachment; filename="evaluation-{case_id}.zip"',
        "Cache-Control": "private, no-store",
    })


@router.post("/{case_id}/evaluation-excel")
def evaluation_excel(case_id: UUID, data: ExcelEvaluationSelection, session: SessionDep):
    payload = ExcelEvaluationService(session).export(str(case_id), data)
    return Response(payload,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="OCRLab_Evaluation.xlsx"',
                 "Cache-Control": "private, no-store"})


@router.post("/{case_id}/evaluation-preview")
def evaluation_preview(case_id: UUID, data: ExcelEvaluationSelection, session: SessionDep):
    """What evaluation-excel would write for the same selection. Reads only; POST for the selection body."""
    response = bounded_json_response(ExcelEvaluationService(session).preview(str(case_id), data))
    response.headers["Cache-Control"] = "private, no-store"
    return response
