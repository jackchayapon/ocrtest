import type {Metrics,ROI} from '@/types';
export type SpatialReference={id:string;roi:ROI|null;text:string};
export type SavedAlignment={contract_version?:2;prediction_units?:'detector_boxes'|'ocr_lines';links?:SpatialLinkV2[];declared_extra?:string[];basis_counts?:Record<string,number>;fixed_gt?:boolean;padding_version?:number;references:SpatialReference[];overrides:SpatialOverride[];ground_truth_raw:string;source_ground_truth:string;confirmed_at:string;prediction:string};
export type SpatialOverride={box_id:string;reference_id:string|null};
export type AlignmentCheck={run_id:string;pipeline_id:string;contract_version?:1|2;ready:boolean;reason:string;mismatch:number;missing:number;extra:number;ambiguous:number};
export type AlignmentReview={ready:boolean;pipelines:AlignmentCheck[]};
export type SpatialResult={run_id:string;geometry_available:boolean;gt_confirmed:boolean;order_complete:boolean;order_source:string;missing:number;extra:number;ambiguous:number;stored_order_metrics:Metrics|null;spatial_metrics:Metrics|null;
 rows:{id:string;order:number;ground_truth:string;prediction:string;model_orders:number[];status:string;metrics:Metrics|null}[];
 matches:{id:string;bbox:[number,number,number,number];text:string;order:number;reference_id:string|null;status:string;candidates:{reference_id:string;overlap:number}[]}[];
 inversions:{first:string;second:string;first_order:number;second_order:number}[]};
// Evaluation Contract v2 (OCRLab_Evaluation_Contract_V2.md). The server decides every basis.
export type LinkBasis='geometry'|'proposal_geometry'|'proposal_order'|'manual';
export type LinkKind='one_to_one'|'split'|'merge'|'merge_split';
export type SpatialLink={box_ids:string[];reference_ids:string[]};
export type SpatialLinkV2=SpatialLink&{kind:LinkKind;basis:LinkBasis};
export type SpatialProposal=SpatialLink&{kind:LinkKind;basis:LinkBasis;reason:'merge'|'overlap'|'displaced'|'reading_order';evidence:{text_similarity:number}};
export type SpatialUnitRow={kind:LinkKind|'missing'|'extra';reference_ids:string[];box_ids:string[];basis:LinkBasis|null;ground_truth:string;prediction:string;metrics:Metrics|null};
// prediction_units: what the OCR output is divided into. 'ocr_lines' = the stored OCR lines (no geometry), used
// whenever the detector boxes do not carry the complete OCR output; detector_boxes_incomplete says boxes existed.
// Open units block confirmation: pending (proposal not decided), unresolved/ambiguous (geometry cannot choose),
// unassigned (no link, no declaration, no proposal). document_metrics = sum over the units; sequence_metrics =
// the separate text-sequence comparison.
export type SpatialResultV2={run_id:string;contract_version:2;contract_revision:number;prediction_units:'detector_boxes'|'ocr_lines';detector_boxes_incomplete:boolean;
 ambiguous:string[];unassigned:string[];sequence_metrics:Metrics|null;geometry_available:boolean;gt_confirmed:boolean;complete:boolean;missing:number;extra:number;
 boxes:{id:string;bbox:[number,number,number,number]|null;text:string;order:number}[];
 links:SpatialLinkV2[];proposals:SpatialProposal[];pending:SpatialProposal[];unresolved:string[];declared_extra:string[];rows:SpatialUnitRow[];
 basis_counts:Partial<Record<LinkBasis,number>>;document_metrics:Metrics|null;overlap_threshold:number};
