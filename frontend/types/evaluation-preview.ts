export type PreviewCell = string | number | boolean | null;
export type PreviewTable = {
  title: string;
  columns: { label: string; kind: "text" | "count" | "percent" | "flag" }[];
  rows: PreviewCell[][];
};
/** Server-built content of the Excel report. The browser only formats it. */
export type EvaluationPreview = {
  title: string;
  revision: string;
  metadata: { label: string; value: string | number; note?: string }[];
  exportable: boolean;
  export_notice: string | null;
  detail: PreviewTable;
  summary: PreviewTable;
};
export type EvaluationSelection = {
  mode: "per_field" | "whole_document";
  pipeline_ids: string[];
  run_ids: string[];
  field_ids: string[];
  revision: string;
};
