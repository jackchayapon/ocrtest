import re
from datetime import date
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.core.config import JOB_FIELDS_CEILING, MAX_JOB_PIPELINES


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ROI(InputModel):
    x1: int = Field(ge=0, strict=True)
    y1: int = Field(ge=0, strict=True)
    x2: int = Field(gt=0, strict=True)
    y2: int = Field(gt=0, strict=True)

    @model_validator(mode="after")
    def valid_bounds(self):
        if self.x2 <= self.x1 or self.y2 <= self.y1:
            raise ValueError("ROI must have positive width and height")
        return self


class TestCaseCreate(InputModel):
    workflow: Literal["legacy", "global"] = "legacy"
    document_id: UUID
    page_number: int | None = Field(default=None, ge=1, strict=True)
    roi: ROI | None = None
    roi_source: Literal["auto", "manual", "none"] = "none"
    ground_truth_raw: str | None = Field(default=None, max_length=100000)
    category_codes: list[str] = Field(default_factory=list, max_length=30)


class TestCaseUpdate(InputModel):
    roi: ROI | None = None
    roi_source: Literal["auto", "manual", "none"] = "none"
    ground_truth_raw: str | None = Field(default=None, max_length=100000)
    category_codes: list[str] | None = Field(default=None, max_length=30)


class GroundTruthUpdate(InputModel):
    ground_truth_raw: str = Field(max_length=100000)
    confirmed: bool = False


class FieldCheck(InputModel):
    ground_truth_raw: str = Field(max_length=100000)


class GlobalFieldInput(InputModel):
    id: UUID
    field_index: int = Field(ge=1, le=10000, strict=True)
    roi: ROI
    source: Literal["auto", "manual"]
    ground_truth_raw: str | None = Field(default=None, max_length=100000)


class GlobalLayoutUpdate(InputModel):
    fields: list[GlobalFieldInput] = Field(max_length=JOB_FIELDS_CEILING)
    confirmed: bool = False

    @model_validator(mode="after")
    def unique_fields(self):
        if len({f.id for f in self.fields}) != len(self.fields) or len({f.field_index for f in self.fields}) != len(self.fields):
            raise ValueError("Global Field IDs and indices must be unique")
        if self.confirmed and not self.fields:
            raise ValueError("Select at least one Global Field before confirming layout")
        return self


class GlobalGroundTruth(InputModel):
    ground_truth_raw: str = Field(max_length=100000)


class GlobalGroundTruthItem(GlobalGroundTruth):
    id: UUID


class GlobalGroundTruthBatch(InputModel):
    fields: list[GlobalGroundTruthItem] = Field(max_length=JOB_FIELDS_CEILING)
    ground_truth_raw: str = Field(max_length=100000)
    evaluation_mode: Literal["whole_document", "per_field"]

    @model_validator(mode="after")
    def unique_ids(self):
        if len({f.id for f in self.fields}) != len(self.fields):
            raise ValueError("Global Field IDs must be unique")
        return self


class EvaluationMode(InputModel):
    mode: Literal["whole_document", "per_field"]


class GlobalEvaluation(EvaluationMode):
    mode: Literal["whole_document", "per_field", "auto"] = "auto"
    global_field_ids: list[UUID] = Field(default_factory=list, max_length=JOB_FIELDS_CEILING)
    require_complete_gt: bool = False
    require_spatial_review: bool = False

    @model_validator(mode="after")
    def valid_selection(self):
        if len(set(self.global_field_ids)) != len(self.global_field_ids):
            raise ValueError("Select each Global Field only once")
        if self.mode == "per_field" and not self.global_field_ids:
            raise ValueError("Select at least one Global Field")
        if self.mode == "whole_document" and self.global_field_ids:
            raise ValueError("Whole Document evaluates the complete layout")
        return self


class RunRequest(InputModel):
    pipelines: list[Annotated[str, Field(min_length=1, max_length=50, pattern=r"^[a-z][a-z0-9_]*$")]] = Field(min_length=1, max_length=MAX_JOB_PIPELINES)

    @field_validator("pipelines")
    @classmethod
    def unique_pipelines(cls, value):
        if len(value) != len(set(value)):
            raise ValueError("Select each pipeline only once")
        return value


class BatchRequest(RunRequest):
    pages: list[int] = Field(min_length=1, max_length=5000)
    category_codes: list[str] = Field(default_factory=list, max_length=30)

    @field_validator("pages", mode="before")
    @classmethod
    def valid_pages(cls, value):
        if not isinstance(value, list) or any(type(page) is not int or not 1 <= page <= 5000 for page in value):
            raise ValueError("Pages must be integers from 1 to 5000")
        return sorted(set(value))


class PipelineConfigUpdate(InputModel):
    name: str = Field(default="Pipeline", min_length=1, max_length=100)
    base_url: str = Field(default="", max_length=500)
    endpoint: str = Field(default="", max_length=500)
    http_method: Literal["POST"] = "POST"
    request_format: Literal["multipart", "json_base64"] = "multipart"
    file_field_name: Literal["image", "images"] = "image"
    enabled: bool = True
    engine: str | None = Field(default=None, max_length=100)
    include_roi: Literal[False] = False
    query_params: dict[str, str] = Field(default_factory=dict)

    @field_validator("query_params")
    @classmethod
    def validate_query(cls, value):
        if set(value) - {"engine", "version"}:
            raise ValueError("Only non-secret engine/version query parameters are supported")
        return value

    @field_validator("base_url")
    @classmethod
    def validate_url(cls, value):
        value = value.strip().rstrip("/")
        if value:
            parts = urlsplit(value)
            if parts.scheme not in {"http", "https"} or not parts.hostname:
                raise ValueError("Base URL must use HTTP or HTTPS")
            if parts.username or parts.password or parts.query or parts.fragment:
                raise ValueError(
                    "Base URL cannot contain credentials, query parameters, or fragments"
                )
        return value

    @field_validator("endpoint")
    @classmethod
    def validate_endpoint(cls, value):
        value = value.strip()
        if value and (
            not value.startswith("/")
            or value.startswith("//")
            or "?" in value
            or "#" in value
            or "\\" in value
        ):
            raise ValueError(
                "Endpoint must be a relative path beginning with / without query parameters"
            )
        return value

    @field_validator("file_field_name")
    @classmethod
    def validate_field_name(cls, value):
        if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_\-]*", value):
            raise ValueError("File field name must be a simple identifier")
        return value


class BenchmarkFilters(BaseModel):
    document_type_id: UUID | None = None
    category: str | None = None
    pipeline: str | None = Field(default=None, max_length=50)
    date_from: date | None = None
    date_to: date | None = None
    document: UUID | None = None
    # Evaluation Contract cohort. Results scored under different contracts are never averaged
    # together; v1 (every result recorded before v2) is the default cohort.
    contract_version: int = Field(default=1, ge=1, le=2)

    @model_validator(mode="after")
    def validate_dates(self):
        if self.date_from and self.date_to and self.date_from > self.date_to:
            raise ValueError("Start date must be on or before end date")
        return self


class ROIUpdate(InputModel):
    roi: ROI | None
    roi_source: Literal["auto", "manual", "none"] = "none"


class CategoriesUpdate(InputModel):
    category_codes: list[str] = Field(max_length=30)


class AutoROIRequest(InputModel):
    page_number: int | None = Field(default=None, ge=1, strict=True)
    auto_roi_mode: Literal["text-line", "layout", "hybrid"] = "text-line"
    expand_text_rois: bool = False


class ErrorFilters(BaseModel):
    pipeline: str | None = Field(default=None, max_length=50)
    category: str | None = Field(default=None, max_length=50)
    error_type: Literal["substitution", "deletion", "insertion"] | None = None
    error_level: Literal["char", "word"] = "char"
    text_kind: Literal["raw", "final"] = "final"
    test_case_id: UUID | None = None
    document: UUID | None = None
    contract_version: int = Field(default=1, ge=1, le=2)  # same cohort rule as BenchmarkFilters


class CalibrationFilters(BaseModel):
    """REQ-12 confidence vs correctness. One population = pipeline x unit of observation x document type."""
    pipeline: str | None = Field(default=None, max_length=50)
    category: str | None = Field(default=None, max_length=50)
    document_type_id: UUID | None = None
    level: Literal["field", "result"] | None = None
    unit: Literal["field", "full_image_field", "document", "roi"] | None = None
    contract_version: int = Field(default=1, ge=1, le=2)  # same cohort rule as BenchmarkFilters
    # No universal threshold is asserted: the user sets it; 0.9 is only the starting value.
    threshold: float = Field(default=0.9, ge=0, le=1)
    correctness: Literal["exact", "cer_at_most"] = "exact"
    max_cer: float = Field(default=0.05, ge=0, le=1)
    target_risk: float | None = Field(default=None, ge=0, le=1)


class DatasetExport(InputModel):
    test_case_ids: list[UUID] = Field(default_factory=list, max_length=200)
    global_field_ids: list[UUID] = Field(default_factory=list, max_length=200)

    @model_validator(mode="after")
    def valid_selection(self):
        if not 1 <= len(self.test_case_ids) + len(self.global_field_ids) <= 200:
            raise ValueError("Select between 1 and 200 samples")
        if len(set(self.global_field_ids)) != len(self.global_field_ids):
            raise ValueError("Select each Global Field only once")
        return self

    @field_validator("test_case_ids")
    @classmethod
    def unique_ids(cls, ids):
        if len(ids) != len(set(ids)):
            raise ValueError("Select each sample only once")
        return ids


class BulkCases(InputModel):
    test_case_ids: list[UUID] = Field(min_length=1, max_length=200)


class BulkDataset(InputModel):
    test_case_ids: list[UUID] = Field(default_factory=list, max_length=200)
    global_field_ids: list[UUID] = Field(default_factory=list, max_length=200)

    @model_validator(mode="after")
    def bounded(self):
        if not 1 <= len(self.test_case_ids) + len(self.global_field_ids) <= 200:
            raise ValueError("Select between 1 and 200 samples")
        return self
