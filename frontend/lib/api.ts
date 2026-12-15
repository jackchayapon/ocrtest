import { ReadCoordinator } from "@/lib/read-coordinator";
import { t, userError } from "@/lib/i18n/th";
import { BASE_PATH } from "@/lib/base-path";
import type { Category, CategoryAnalytics, Document, EvaluationMode, GlobalField, MatrixRow, PipelineConfig, QueryFilters, RunResponse, TestCase, TestCaseInput } from "@/types";

// Unset: the local backend. Empty: same origin (a reverse proxy serves <context root>/api beside the pages).
export const API_BASE_URL = (process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:8000").replace(/\/$/, "") || BASE_PATH;

export const saveFullImageAlignment=(id:string,data:{run_id:string;references:import('@/types/spatial-comparison').SpatialReference[];overrides:import('@/types/spatial-comparison').SpatialOverride[];confirmed_gt:boolean;text_only?:boolean;contract_version?:1|2;links?:import('@/types/spatial-comparison').SpatialLink[];extra_box_ids?:string[]})=>request<TestCase>(`/test-cases/${id}/full-image-alignment`,{method:'PUT',body:JSON.stringify(data)});
export const getAlignmentReview=(id:string)=>request<import('@/types/spatial-comparison').AlignmentReview>(`/test-cases/${id}/alignment-review`);
export const clearFullImageAlignment=(id:string,runId:string)=>request<TestCase>(`/test-cases/${id}/full-image-alignment/${runId}`,{method:'DELETE'});
export const getFullImageReferences=(id:string)=>request<{references:import('@/types/spatial-comparison').SpatialReference[];geometry_available:boolean}>(`/test-cases/${id}/full-image-alignment`);

export function assetUrl(path: string): string {
  return path.startsWith("http") ? path : `${API_BASE_URL}${path}`;
}

export const deletePipeline = (id: string) => request<void>(`/pipelines/${encodeURIComponent(id)}`, {method:"DELETE"});

const reads = new ReadCoordinator();
export const invalidatePipelineCatalog = () => reads.mutated("/pipelines");
export class APIError extends Error {
  constructor(message:string,public readonly status:number,public readonly routeMissing=false,public readonly retryAfter?:string|null,public readonly retrySafe=false){super(message);this.name="APIError";}
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  if (typeof window === "undefined") return fetchJSON<T>(path, init);
  const method = (init?.method || "GET").toUpperCase();
  if (method === "GET") {
    return reads.read(path, key => fetchJSON<T>(key, init), !!init?.signal || !!init?.headers);
  }
  const value = await fetchJSON<T>(path, init);
  reads.mutated(path);
  return value;
}

async function fetchJSON<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/api${path}`, {
      ...init,
      headers: init?.body instanceof FormData ? init.headers : { "Content-Type": "application/json", ...init?.headers },
      cache: "no-store",
    });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new Error(t("Cannot reach the backend. Check that the API is running and try again."));
  }
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    const detail = error?.detail;
    const message = typeof detail === "string" ? detail : Array.isArray(detail)
      ? validationMessage(detail)
      : `Request failed (${response.status}). Please try again.`;
    throw new APIError(userError(message, response.status),response.status,response.status===404&&detail==="Not Found",response.headers.get("Retry-After"),response.headers.get("X-OCRLab-Retry-Safe")==="pre-admission");
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

/** FastAPI/Pydantic 422 list -> one readable line naming each field and its reason. */
export function validationMessage(detail: { loc?: (string | number)[]; msg?: string }[]): string {
  const parts = detail.slice(0, 3).map(item => {
    const field = (item.loc || []).filter(part => part !== "body" && typeof part === "string").join(".");
    const reason = validationReason((item.msg || "").replace(/^Value error, /, ""));
    return field ? `${fieldLabel(field)}: ${reason}` : reason;
  });
  return `ข้อมูลไม่ถูกต้อง — ${parts.join(" · ")}`;
}
const FIELD_LABELS: Record<string, string> = {
  name: "ชื่อ", det_model_id: "โมเดล Text Detection", rec_model_id: "โมเดล Text Recognition",
  det_version: "เวอร์ชัน DET", rec_version: "เวอร์ชัน REC", det_weight: "Weight DET", rec_weight: "Weight REC",
  execution_mode: "รูปแบบการเรียก", source: "ประเภทโมเดล", provider_id: "Provider", batch_path: "Batch API Path",
  single_path: "Single API Path", version: "Version", weight: "Weight", endpoint: "API Endpoint URL",
};
const fieldLabel = (field: string) => FIELD_LABELS[field] || field;
function validationReason(reason: string): string {
  const known: Record<string, string> = {
    "Unsupported custom weight": "Weight นี้ใช้กับ Custom แบบเรียก API เดียวไม่ได้",
    "Select both DET and REC versions": "เลือกเวอร์ชันทั้ง DET และ REC",
    "Select a detection model only for DET + REC pipelines": "เลือกโมเดล Text Detection",
    "Select a recognition model for separate DET/REC pipelines only": "เลือกโมเดล Text Recognition",
    "Pipeline name cannot be blank": "ต้องระบุชื่อ",
    "Field required": "ต้องระบุ",
  };
  return known[reason] || reason;
}

function query(filters?: QueryFilters): string {
  const params = new URLSearchParams();
  Object.entries(filters ?? {}).sort(([a], [b]) => a.localeCompare(b)).forEach(([key, value]) => { if (value !== undefined && value !== "") params.set(key, String(value)); });
  return params.size ? `?${params}` : "";
}

// Absolute UI ceiling (backend JOB_FIELDS_CEILING); the server's /upload-config value governs below it.
export const JOB_CEILING = { fields: 240, pipelines: 5 } as const;
export const getUploadConfig = () => request<{ max_upload_mb: number; pdf_render_dpi: number; max_image_pixels: number; max_image_dimension: number; max_pdf_pages: number; ocr_queue_capacity: number; max_job_fields: number; max_job_pipelines: number; max_job_units?: number; max_detection_regions?: number; max_ocr_text_characters?: number }>("/upload-config");
export const saveGlobalGTBatch = (id:string,fields:GlobalField[],ground_truth_raw:string,evaluation_mode:EvaluationMode) => request<TestCase>(`/test-cases/${id}/global-ground-truth`,{method:"PUT",body:JSON.stringify({fields:fields.map(f=>({id:f.id,ground_truth_raw:f.ground_truth_raw??""})),ground_truth_raw,evaluation_mode})});
export const getDocumentPage = (id: string, page_number?: number) => request<Document>(`/documents/${id}${page_number === undefined ? "" : `?page_number=${page_number}`}`);
export const getGatewayStatus = () => request<import("@/types").GatewayStatus>("/integrations/model-gateway/status");
export const getAutoROIs = (id: string, auto_roi_mode = "text-line", page_number: number | null = null) => request<import("@/types").AutoROIResponse>(`/documents/${id}/auto-rois`, { method: "POST", body: JSON.stringify({ auto_roi_mode, expand_text_rois: false, page_number }) });
export const getCategories = () => request<Category[]>("/categories");
export const getPipelines = () => request<PipelineConfig[]>("/pipelines");
/** Only pipelines the backend accepts for NEW OCR execution (pipeline AND provider enabled). */
export const getAvailablePipelines = () => request<PipelineConfig[]>("/pipelines?available=true");
export const isAvailable = (p: PipelineConfig) => p.effective_enabled ?? p.enabled;
export const setPipelineEnabled = (id: string, enabled: boolean) => request<PipelineConfig>(`/pipelines/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ enabled }) });
export const getOCRModels = () => request<import("@/types").OCRModel[]>("/pipelines/models");
export const saveOCRModel = (value: Omit<import("@/types").OCRModel, "id">, id?: string) => request<import("@/types").OCRModel>(id ? `/pipelines/models/${id}` : "/pipelines/models", { method: id ? "PUT" : "POST", body: JSON.stringify(value) });
export const saveDynamicPipeline = (value: import("@/types").DynamicPipelineInput, id?: string) => request<PipelineConfig>(id ? `/pipelines/${id}/definition` : "/pipelines", { method: id ? "PUT" : "POST", body: JSON.stringify(value) });
export const updatePipeline = (id: string, value: Partial<PipelineConfig>) => request<PipelineConfig>(`/pipelines/${id}`, { method: "PUT", body: JSON.stringify(value) });
export const testConnection = (id: string) => request<{ status: string; message: string }>(`/pipelines/${id}/test-connection`, { method: "POST" });
export const uploadDocument = (file: File, documentTypeId?: string,signal?:AbortSignal) => { const form = new FormData(); form.set("file", file); if(documentTypeId)form.set("document_type_id",documentTypeId); return request<Document>("/documents", { method: "POST", body: form,signal }); };
export const createTestCase = (input: TestCaseInput) => request<TestCase>("/test-cases", { method: "POST", body: JSON.stringify(input) });
export const getTestCase = (id: string) => request<TestCase>(`/test-cases/${id}`);
export const compareSpatialV2 = (id:string, data:{run_id:string;references:import('@/types/spatial-comparison').SpatialReference[];links:import('@/types/spatial-comparison').SpatialLink[]|null;extra_box_ids:string[];confirmed_gt:boolean}) => request<import('@/types/spatial-comparison').SpatialResultV2>(`/test-cases/${id}/spatial-comparison`,{method:'POST',body:JSON.stringify({...data,contract_version:2})});
export const compareSpatial = (id:string, data:{run_id:string;references:import('@/types/spatial-comparison').SpatialReference[];overrides:import('@/types/spatial-comparison').SpatialOverride[];confirmed_gt:boolean}) => request<import('@/types/spatial-comparison').SpatialResult>(`/test-cases/${id}/spatial-comparison`,{method:'POST',body:JSON.stringify(data)});
export const deleteTestCase = (id: string) => request<void>(`/test-cases/${id}`, { method: "DELETE" });

export type AppLog = { id: string; created_at: string; level: string; event_type: string; message: string; page_number: number | null; pipeline_id: string | null; pipeline_name: string | null; document_name: string | null; document_id: string | null; test_case_id: string | null; test_case_exists: boolean; outcome: string; request_id: string | null; gateway_request_id: string | null; metadata: { error_code?: string; duration_ms?: number; count?: number } };
export const getLogs = (params: URLSearchParams) => request<{ enabled?:boolean; total: number; items: AppLog[] }>(`/logs?${params}`);
export type PageProgress = { event: string; page?: number; pages?: number[]; status?: string; test_case_id?: string; message?: string };
export async function runPages(id: string, pages: number[], pipelines: string[], category_codes: string[], onEvent: (event: PageProgress) => void) {
  const response = await fetch(`${API_BASE_URL}/api/documents/${id}/run-pages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pages, pipelines, category_codes }) });
  if (!response.ok || !response.body) throw new Error("เริ่มประมวลผลไม่ได้ กรุณาตรวจหมายเลขหน้าและการเชื่อมต่อ");
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = "", finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n"); buffer = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) { const event = JSON.parse(line) as PageProgress; if (event.event === "batch_finished") finished = true; onEvent(event); }
      if (done) break;
    }
    if (!finished) throw new Error("การเชื่อมต่อขาด กรุณาตรวจประวัติและบันทึกการทำงานก่อนลองใหม่");
  } finally { reader.releaseLock(); }
}
export const updateTestCase = (id: string, input: Partial<TestCaseInput>) => request<TestCase>(`/test-cases/${id}`, { method: "PUT", body: JSON.stringify(input) });
export const saveGroundTruth = (id: string, ground_truth_raw: string, confirmed = false) => request<TestCase>(`/test-cases/${id}/ground-truth`, { method: "PUT", body: JSON.stringify({ ground_truth_raw, confirmed }) });
export async function runPipelines(id: string, pipelines: string[]): Promise<RunResponse> {
  // Compatibility caller for historical cases; execution is still a durable job.
  const requestKey=`ocrlab-job:${id}:request:${JSON.stringify(pipelines)}`;
  const key=typeof window!=="undefined"?localStorage.getItem(requestKey)||crypto.randomUUID():crypto.randomUUID();
  if(typeof window!=="undefined")localStorage.setItem(requestKey,key);
  const job = await createOCRJob(id,pipelines,key);
  if(typeof window!=="undefined")localStorage.removeItem(requestKey);
  let state=job;
  while(state.status==="queued"||state.status==="running"){
    await new Promise(resolve=>setTimeout(resolve,2500));
    state=await getOCRJob(job.job_id);
  }
  if(state.status==="failed"&&!state.run_ids.length)throw new Error(state.safe_error_message||"งาน OCR ไม่สำเร็จ");
  return getOCRJobResults(job.job_id);
}
export type OCRJob = {
 job_id: string; test_case_id: string; status: "queued"|"running"|"completed"|"partial_success"|"failed"|"cancelled";
 pipeline_ids: string[]; total_fields: number; total_pipelines: number; completed_units: number; failed_units: number;
 completed_pipelines: number; progress_percent: number; current_pipeline_id: string|null; current_field_index: number|null;
 started_at: string|null; finished_at?: string|null; created_at: string; updated_at: string; safe_error_message: string|null; run_ids: string[]; attempt_count?: number; max_attempts?: number; error_code?: string|null;
};
export const createOCRJob = (id: string, pipelines: string[], idempotency_key: string) => request<OCRJob>(`/test-cases/${id}/jobs`, {method:"POST",body:JSON.stringify({pipelines,idempotency_key})});
export const getOCRJob = (id: string, signal?: AbortSignal) => request<OCRJob>(`/ocr-jobs/${id}`, {signal});
export const getCaseOCRJob = (id: string, signal?: AbortSignal) => request<OCRJob|null>(`/test-cases/${id}/jobs`, {signal});
export const getOCRJobResults = (id: string, signal?: AbortSignal) => request<RunResponse>(`/ocr-jobs/${id}/results`, signal ? {signal} : undefined);
export const checkField = (caseId: string, runId: string, fieldId: string, ground_truth_raw: string) => request<import("@/types").FieldComparison>(`/test-cases/${caseId}/runs/${runId}/fields/${fieldId}/check`, { method: "POST", body: JSON.stringify({ ground_truth_raw }) });
export const saveFieldGT = (caseId: string, runId: string, fieldId: string, ground_truth_raw: string, confirmed: boolean) => request<import("@/types").OCRField>(`/test-cases/${caseId}/runs/${runId}/fields/${fieldId}/ground-truth`, { method: "PUT", body: JSON.stringify({ ground_truth_raw, confirmed }) });
export const getHistory = (filters?: QueryFilters, signal?: AbortSignal, compact = false) => request<TestCase[]>(`/history${query(filters)}${query(filters) ? "&" : "?"}view=summary&latest=true${compact ? "&compact=true" : ""}`, { signal });
export const getMatrix = (filters?: QueryFilters, signal?: AbortSignal) => request<MatrixRow[]>(`/matrix${query(filters)}`, { signal });
export const getAnalyticsSummary = (filters?: QueryFilters, signal?: AbortSignal) => request<import("@/types").AnalyticsSummary>(`/analytics/summary${query(filters)}`, { signal });
// Optional bundle is backward-compatible with an older backend during rollout.
export const getAnalyticsDashboard = (filters?: QueryFilters, signal?: AbortSignal) => request<import("@/types").AnalyticsSummary & { matrix?: MatrixRow[]; comparison?: import("@/types/comparison").Comparison }>(`/analytics/summary${query(filters)}${query(filters) ? "&" : "?"}dashboard=true`, { signal });
export const getAnalyticsPipelines = (signal?: AbortSignal) => request<import("@/types").AnalyticsPipeline[]>("/analytics/pipelines", { signal });
export const getAnalysisGroups = (dimension: "document-types" | "categories", filters?: QueryFilters) => request<import("@/types").AnalyticsGroup[]>(`/analytics/${dimension}${query(filters)}`);
export const getCategoryAnalytics = (filters?: QueryFilters) => request<CategoryAnalytics[]>(`/analytics/categories${query(filters)}`);
export type ErrorGroup = { pipeline_id: string; error_type: string; ground_truth_unit: string | null; ocr_unit: string | null; count: number; test_case_count: number; cases: { id: string; document_id: string; filename: string; page_number: number | null; categories: string[] }[] };
// One Evaluation Contract cohort per answer; the server reports how many results it left out.
export type ErrorAnalysis = { total: number; items: ErrorGroup[]; contract_version?: number; other_contract_results?: number; superseded_results?: number };
export const getErrorAnalysis = (params: URLSearchParams) => request<ErrorAnalysis>(`/analytics/errors?${params}`);
// REQ-12 confidence vs correctness (read-only). One population = pipeline × level × document type.
export type CalibrationBin = { lower: number; upper: number; count: number; mean_confidence: number | null; accuracy: number | null };
export type CalibrationPolicy = { target_risk: number; selection_count: number; evaluation_count: number; threshold: number | null; evaluation_coverage: number | null; evaluation_risk: number | null; evaluation_accepted: number | null; reason?: string };
export type CalibrationPopulation = {
  pipeline_id: string; pipeline_name: string; level: "field" | "result"; confidence_kind: string; document_type_id: string | null;
  // What one sample is. One population never holds two units (a cropped Field and a whole page are different things to score).
  unit?: "field" | "full_image_field" | "document" | "roi"; unit_label?: string;
  samples: number; with_confidence: number; without_confidence: number; correct: number; incorrect: number;
  without_confidence_reasons?: { missing: number; invalid: number };
  mean_confidence: number | null; accuracy: number | null;
  quadrants: { hc_correct: number; hc_incorrect: number; lc_correct: number; lc_incorrect: number };
  auto_accepted: number; high_confidence_error_rate: number | null; review_workload: number; review_coverage: number | null;
  bins: CalibrationBin[]; risk_coverage: { threshold: number; accepted: number; coverage: number | null; risk: number | null }[];
  established: boolean; not_established_reasons: string[]; held_out_policy: CalibrationPolicy | null;
};
export type CalibrationReport = {
  contract_version: number; threshold: number; correctness: { definition: "exact" | "cer_at_most"; max_cer: number | null };
  probabilistic: boolean; calibration_metrics_note: string; minimums: { samples: number; per_class: number; per_half: number };
  populations: CalibrationPopulation[];
};
export const getCalibration = (params: URLSearchParams) => request<CalibrationReport>(`/analytics/calibration?${params}`);
export const recomputeErrors = (id: string) => request<{ recomputed_runs: number }>(`/test-cases/${id}/errors/recompute`, { method: "POST" });
export type DatasetSample = { document_type_id?: string | null; document_type_name?: string | null; id: string; test_case_id?: string; global_field_id?: string | null; field_index?: number | null; document_id: string; filename: string; page_number: number | null; roi: import("@/types").ROI; ground_truth_raw: string; updated_at: string; source_sha256: string | null; categories: string[]; source_available?: boolean };
export const getDatasetSamples = (params: URLSearchParams) => request<{ total: number; items: DatasetSample[] }>(`/dataset/samples?${params}`);
export async function exportDataset(test_case_ids: string[]) {
  const response = await fetch(`${API_BASE_URL}/api/dataset/export`, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ test_case_ids: test_case_ids.filter(id=>!id.startsWith("field:")).map(id=>id.replace(/^case:/,"")), global_field_ids: test_case_ids.filter(id=>id.startsWith("field:")).map(id=>id.slice(6)) }) });
  if (!response.ok) { const error = await response.json().catch(() => null); throw new Error(typeof error?.detail === "string" ? error.detail : "ส่งออก Dataset ไม่สำเร็จ กรุณาลองใหม่"); }
  return response.blob();
}
export const cropUrl = (id: string, roi: import("@/types").ROI, page_number: number | null = null) => assetUrl(`/api/documents/${id}/crop?${new URLSearchParams(Object.entries({ ...roi, ...(page_number ? { page_number } : {}) }).map(([k, v]) => [k, String(v)]))}`);
export async function loadSample(): Promise<File> {
  const response = await fetch(`${BASE_PATH}/sample-document.png`);
  if (!response.ok) throw new Error(t("The sample document could not be loaded."));
  return new File([await response.blob()], "sample-document.png", { type: "image/png" });
}

export const saveGlobalLayout = (id: string, fields: import("@/types").GlobalField[], confirmed: boolean) => request<TestCase>(`/test-cases/${id}/global-fields`, {method: "PUT", body: JSON.stringify({fields: fields.map(({id,field_index,roi,source,ground_truth_raw})=>({id,field_index,roi,source,ground_truth_raw})),confirmed})});
export const saveGlobalGT = (caseId: string, field: import("@/types").GlobalField) => request<TestCase>(`/test-cases/${caseId}/global-fields/${field.id}/ground-truth`, {method:"PUT",body:JSON.stringify({ground_truth_raw:field.ground_truth_raw ?? ""})});
export const setEvaluationMode = (caseId: string, mode: import("@/types").EvaluationMode) => request<TestCase>(`/test-cases/${caseId}/evaluation-mode`, {method:"PUT",body:JSON.stringify({mode})});
export const evaluateGlobal = (caseId: string, mode: import("@/types").EvaluationMode | "auto", global_field_ids: string[] = [], require_complete_gt = false, require_spatial_review = false) => request<TestCase>(`/test-cases/${caseId}/evaluate`, {method:"POST",body:JSON.stringify({mode,global_field_ids,require_complete_gt,require_spatial_review})});

export const getDocumentTypes = () => request<import("@/types").DocumentType[]>("/document-types");
export const createDocumentType = (name: string) => request<import("@/types").DocumentType>("/document-types", {method:"POST", body:JSON.stringify({name})});
export const archiveDocumentType = (id: string) => request<import("@/types").DocumentType>(`/document-types/${id}`, {method:"DELETE"});
export const excludeDatasetSample = (id: string, kind: "field" | "case") => request<{excluded: boolean}>(`/dataset/items/${id}?kind=${kind}`, {method:"DELETE"});

export const updateDocumentType = (id: string, typeId: string, page?: number | null) => request<Document>(`/documents/${id}/type${page?`?page_number=${page}`:""}`, {method:"PUT",body:JSON.stringify({document_type_id:typeId||null})});

export const getComparison = (filters: import("@/types").QueryFilters, includeArchived=false, signal?: AbortSignal) => request<import("@/types/comparison").Comparison>(`/analytics/comparison?${new URLSearchParams({...Object.fromEntries(Object.entries(filters).filter(([,v])=>v!=null).map(([k,v])=>[k,String(v)])),include_archived:includeArchived?"1":"0"})}`, { signal });


export const bulkDeleteTestCases = (ids:string[]) => request<{requested:number;deleted:number;already_missing:number}>("/test-cases/bulk-delete",{method:"POST",body:JSON.stringify({test_case_ids:ids})});
export const bulkExcludeDataset = (ids:string[]) => request<{requested:number;excluded:number;already_excluded:number;not_found:number}>("/dataset/items/bulk-exclude",{method:"POST",body:JSON.stringify({test_case_ids:ids.filter(id=>!id.startsWith("field:")),global_field_ids:ids.filter(id=>id.startsWith("field:")).map(id=>id.slice(6))})});

export const getErrorInsights = (caseId: string, filters: {pipeline_id: string; field_id?: string; mode?: import("@/types").EvaluationMode; character?: string}, signal?: AbortSignal) => {
  const params = new URLSearchParams();
  for (const [key,value] of Object.entries(filters)) if(value !== undefined) params.set(key,value);
  return request<import("@/types/evaluation-insights").ErrorInsights>(`/test-cases/${encodeURIComponent(caseId)}/error-summary?${params}`, {signal});
};
export async function exportEvaluationReport(caseId: string, mode: import("@/types").EvaluationMode) {
  const response = await fetch(`${API_BASE_URL}/api/test-cases/${encodeURIComponent(caseId)}/evaluation-report?mode=${mode}`, {cache:"no-store"});
  if(!response.ok) { const error = await response.json().catch(()=>null); throw new Error(typeof error?.detail==="string"?error.detail:"Export failed"); }
  const url=URL.createObjectURL(await response.blob()), a=document.createElement("a");
  a.href=url; a.download=`evaluation-${caseId}.zip`; a.click(); setTimeout(()=>URL.revokeObjectURL(url),0);
}

// A read sent as POST, so it must not invalidate the saved reads the way request() does after a mutation.
export const getEvaluationPreview = (caseId: string, selection: import("@/types/evaluation-preview").EvaluationSelection, signal: AbortSignal) =>
  fetchJSON<import("@/types/evaluation-preview").EvaluationPreview>(`/test-cases/${encodeURIComponent(caseId)}/evaluation-preview`, {method:"POST",body:JSON.stringify(selection),signal});

export async function exportEvaluationExcel(caseId: string, selection: import("@/types/evaluation-preview").EvaluationSelection) {
 const response=await fetch(API_BASE_URL+"/api/test-cases/"+encodeURIComponent(caseId)+"/evaluation-excel",{
  method:"POST",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(selection)
 });
 if(!response.ok){const error=await response.json().catch(()=>null);throw new Error(typeof error?.detail==="string"?error.detail:"ส่งออก Excel ไม่สำเร็จ");}
 const url=URL.createObjectURL(await response.blob()),link=document.createElement("a");
 link.href=url;link.download="OCRLab_Evaluation.xlsx";link.click();setTimeout(()=>URL.revokeObjectURL(url),0);
}
export async function getExternalOCRProviders(): Promise<import("@/types").ExternalOCRProvider[]> {
  return request("/pipelines/external-providers");
}
