export type EvaluationMode = "whole_document" | "per_field";
export type PipelineId = string;
export type ROI = { x1: number; y1: number; x2: number; y2: number };
export type ROISource = "auto" | "manual" | "none";
/** Evaluation Contract v2 markers of a stored score. `contract_revision` 2 = the score is the sum over the confirmed
 *  correspondence groups and `sequence_metrics` is the separate text-sequence comparison (stored OCR order against the
 *  document GT, no correspondence). A v2 score without `contract_revision` was stored by scoring revision 1. */
export type ContractMarkers = { contract_version?: number; contract_revision?: number; scoring?: "correspondence_groups"; sequence_metrics?: Metrics & { character_edits: number; word_edits: number; gt_characters: number; gt_words: number } };
export type FieldComparison = Metrics & ContractMarkers & { character_edits: number; word_edits: number; gt_characters: number; gt_words: number; normalized_ocr: string; normalized_ground_truth: string; spans: { kind: "equal" | "substitution" | "insertion" | "deletion"; text: string; missing?: string | null }[] };
export type GlobalField = {id: string; field_index: number; roi: ROI; source: "auto" | "manual"; ground_truth_raw: string | null; ground_truth_normalized?: string | null; confirmed_at: string | null};
export type OCRField = { global_field_id?: string | null; status?: "success" | "error"; diagnostics?: Record<string, unknown> | null; id: string; pipeline_run_id: string; field_index: number; geometry: Partial<OCRBox>; ocr_text: string; confidence: number | null; ground_truth_raw: string | null; ground_truth_normalized: string | null; confirmed_at: string | null; evaluation: FieldComparison | null };
export type FieldSummary = { confirmed_fields: number; total_fields: number; cer: number | null; wer: number | null; exact_match: boolean | null };
export type ViewerBox = { id: string; bbox: [number, number, number, number]; polygon?: [number, number][] | null; text: string; confidence: number | null; color: string; pipelineId: string };
export type DocumentType = {id: string; name: string; active: boolean; system: boolean};
export type Document = { document_type_id?: string | null; document_type_name?: string | null; id: string; filename: string; mime_type: string; width: number; height: number; created_at: string; storage_key: string; image_url: string; sha256?: string; document_type: "image" | "pdf"; page_count: number; page_number: number | null; pdf_render_dpi?: number | null };
export type Category = { id: string; code: string; display_name: string };
export type Metrics = { cer: number | null; wer: number | null; exact_match: boolean };
export type OCRBox = { bbox: [number, number, number, number]; polygon?: [number, number][] | null; crop_bbox?: [number, number, number, number] | null; crop_polygon?: [number, number][] | null; text: string; confidence: number | null; det_confidence?: number | null; rec_confidence?: number | null };
export type PipelineRun = {
  document_evaluation?: (FieldComparison & {prediction: string; alignment_applied?: boolean; ground_truth_raw?: string; line_confidences?: (number|null)[]|null; mode: "whole_document"; evaluated_at: string; line_evaluations?: FieldComparison[]}) | null;
  id: string; pipeline_id: string; pipeline_name: string; status: "success" | "error";
  raw_text: string | null; final_text: string | null; text: string | null; normalized_text: string | null;
  confidence: number | null; processing_time_ms: number | null; boxes: OCRBox[];
  timing_semantics?: "wall_clock_v1" | "legacy_recorded" | "not_loaded";
  rec_batch_size?: number | null;
  wall_time_ms?: number | null; run_wall_time_ms?: number | null; total_field_compute_ms?: number | null;
  raw_response: Record<string, unknown> | null; error_message: string | null; created_at: string;
  metrics: Metrics | null; raw_metrics: Metrics | null;
  fields?: OCRField[]; field_summary?: FieldSummary;
  input_sha256?: string | null; input_width?: number | null; input_height?: number | null; request_id?: string | null; gateway_request_id?: string | null;
  gateway_duration_ms?: number | null; gateway_service?: string | null; gateway_model?: string | null;
  detector_model?: string | null; recognizer_model?: string | null; error_code?: string | null;
  original_width?: number | null; original_height?: number | null; roi?: ROI | null;
  crop_width?: number | null; crop_height?: number | null; crop_sha256?: string | null;
  input_byte_size?: number | null; input_format?: string | null; crop_stage?: string | null;
  model_info?: { detector?: string | null; recognizer?: string | null; service?: string | null; gateway_model?: string | null };
};
export type TestCase = { source_available?: boolean; has_ground_truth?: boolean; history_status?: string;
  full_image_alignment?: Record<string,import('./spatial-comparison').SavedAlignment> | null;
  evaluation_mode?: EvaluationMode; document_gt_confirmed_at?: string | null;
  gt_prefill?: {status:"pending"|"ready"|"partial"|"unavailable"|"skipped";field_ids?:string[];det_endpoint?:string;rec_endpoint?:string} | null;
  workflow?: "legacy" | "global"; global_fields?: GlobalField[]; layout_confirmed_at?: string | null; layout_locked_at?: string | null;
  id: string; document_id: string; document: Document; roi: ROI | null;
  roi_source?: ROISource;
  page_number: number | null;
  ground_truth_raw: string | null; ground_truth_normalized: string | null;
  status: "draft" | "tested" | "confirmed"; created_at: string; updated_at: string;
  categories: Category[]; runs: PipelineRun[];
};
export type PipelineConfig = {
  execution_mode?: "integrated" | "det_rec" | "rec" | "external_api" | null; source?: "custom" | "official" | "external_api" | null;
  external_provider?: {provider_id: string; provider_name: string; adapter: string; fingerprint: string};
  integrated_options?: {version?: "5" | "6"; det_weight: string; rec_weight: string; paddle_model_defaults?: boolean; det_version?: "5" | "6" | null; rec_version?: "5" | "6" | null} | null;
  det_model_id?: string | null; rec_model_id?: string | null;
  det_model?: OCRModel | null; rec_model?: OCRModel | null;
  id: string; pipeline_id: string; name: string;
  base_url: string | null; endpoint: string | null; http_method: "POST" | "PUT";
  request_format: "multipart" | "json_base64" | "binary" | "custom";
  file_field_name: string | null; enabled: boolean; engine: string | null; include_roi: boolean;
  last_connection_status: string | null; created_at: string; updated_at: string;
  query_params?: Record<string, string>; api_key_configured?: boolean;
  /** Backend-authoritative: pipeline.enabled AND (provider.enabled for external pipelines). */
  effective_enabled?: boolean;
  unavailable_reason?: "pipeline_disabled" | "provider_disabled" | "provider_missing" | null;
};
export type OCRModel = {
  id: string; name: string; kind: "det" | "rec"; source: "custom" | "official";
  version: string; weight: string; single_path: string; batch_path: string;
};
export type DynamicPipelineInput = {
  name: string; source: "custom" | "official" | "external_api"; execution_mode: "integrated" | "det_rec" | "rec" | "external_api";
  provider_id?: string;
  det_model_id: string | null; rec_model_id: string | null; enabled: boolean;
  version: "5" | "6"; det_weight: string; rec_weight: string;
  paddle_model_defaults?: boolean; det_version?: "5" | "6" | null; rec_version?: "5" | "6" | null;
};
export type ExternalOCRProvider = {
  id: string; name: string; endpoint: string; readiness_url: string | null; http_method: "POST";
  request_format: "multipart" | "json_base64"; image_field: string;
  response_adapter: "openthai_v1" | "text_json";
  auth_mode: "none" | "bearer" | "x_api_key" | "custom_header"; auth_header: string;
  api_key_configured: boolean;
  managed?: boolean; enabled?: boolean; revision?: number; text_path?: string; confidence_path?: string | null;
  timeout_seconds?: number; max_response_bytes?: number;
};
export type MatrixRow = {
  retired?: boolean; min_cer?: number | null; max_cer?: number | null; timed_runs: number;
  pipeline_id: string; pipeline_name: string; tests: number; successful_runs: number;
  failed_runs: number; evaluated_runs: number; cer: number | null; wer: number | null;
  exact_match_rate: number | null; avg_time_ms: number | null; avg_confidence: number | null;
  avg_gateway_time_ms?: number | null;
};
export type CategoryAnalytics = { code: string; display_name: string; test_cases: number; pipelines: MatrixRow[] };
export type QueryFilters = { document_type_id?: string; category?: string; pipeline?: string; date_from?: string; date_to?: string; document?: string; limit?: number; offset?: number; contract_version?: 1 | 2 };
export type AnalyticsPipeline = { pipeline_id: string; pipeline_name: string; retired: boolean };
export type AnalyticsSummary = {
  test_cases: number; history_cases: number; latest_results: number; evaluated_results: number;
  evaluated_cases: number; evaluated_pipelines: number; coverage: number | null;
  minimum_samples: number; fastest_progress: number; fastest: MatrixRow | null; lowest_cer_ties: number;
  contract_version?: 1 | 2; other_contract_results?: number; superseded_results?: number;
  lowest_cer: null | {cer: number; pipeline_id: string; pipeline_name: string; retired: boolean;
    run_id: string; test_case_id: string; filename: string; page_number: number | null;
    evaluated_at: string; date_source: "evaluation" | "metric" | "run"; evaluation_mode: string; href: string};
};
export type AnalyticsGroup = AnalyticsSummary & {code: string; display_name: string; pipelines: MatrixRow[]; best_pipeline: MatrixRow | null};
export type TestCaseInput = { workflow?: "legacy" | "global"; document_id: string; roi: ROI | null; roi_source?: ROISource; ground_truth_raw: string | null; category_codes: string[]; page_number?: number | null };
export type RunResponse = { test_case_id: string; runs: PipelineRun[] };
export type AutoROISuggestion = { id: string; roi: ROI; score: number | null; source: string };
export type AutoROIResponse = { regions: AutoROISuggestion[]; request_id?: string | null };
export type GatewayStatus = { gateway: string; mint: string; hutch_crop: string; hutch_full: string; benchmark: string; thai_ft_v2: string; hutch_fine_tune_v2?: string; auto_roi: string; api_key_configured: boolean; message?: string; services?: Partial<Record<"det"|"rec"|"layout_leaf"|"layout_pipeline"|"table_v2", "available"|"unavailable">> };
