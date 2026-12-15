import ipaddress
import re
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import httpx
from pydantic import Field, PrivateAttr, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_ROOT = Path(__file__).resolve().parents[2]

# Release ceiling; stale environment overrides must not bypass admission.
WORKLOAD_LIMITS = dict(max_upload_mb=10, max_image_pixels=2_000_000,
                       max_image_dimension=8000, max_pdf_pages=20,
                       model_gateway_max_response_mb=8, ocr_max_concurrent_tasks=1,
                       ocr_max_concurrent_fields=1, ocr_gateway_batch_size=16)
# REC line crops of one Field per Gateway request. 16 was measured against the real Gateway:
# identical text/confidence to 1-per-request, 6x fewer REC requests, 25% less REC time
# (docs/server/PERFORMANCE_BENCHMARK.md). Fields still run one at a time.
# Job capacity. The defaults are the released 80 Fields x 5 Pipelines = 400 units. A host with
# more resources may raise Fields per job with OCR_JOB_MAX_FIELDS (a new name, so a stale
# MAX_JOB_FIELDS left in an older environment still cannot expand capacity), up to the ceiling
# that was measured end to end (docs/server/PERFORMANCE_BENCHMARK.md). Above it: startup error.
# 480 x 5 was only explored: the full Excel/preview of such a case exceeds the report bound.
MAX_JOB_FIELDS = 80
MAX_JOB_PIPELINES = 5
MAX_JOB_UNITS = 400
JOB_FIELDS_CEILING = 240
MAX_DETECTION_REGIONS = 128
MAX_OCR_TEXT_CHARACTERS = 32768


def trusted_internal_endpoints(value):
    """Parse EXTERNAL_OCR_TRUSTED_ENDPOINTS: operator-approved private destinations.

    Entries are separated by commas or whitespace; each is ``https://host[:port]/exact/path=IP``
    (one address, optionally written /32 or /128). Only that scheme, hostname, port and path may
    connect, and only when every DNS answer is one of the listed addresses for it. Empty = none:
    every external provider stays limited to public addresses. Returns
    {(host, port, path): frozenset(ip_address)}; raises ValueError on anything else.
    """
    result = {}
    for entry in re.split(r"[\s,]+", value.strip()) if value.strip() else []:
        url, sep, address = entry.rpartition("=")
        parts = urlsplit(url)
        if (not sep or parts.scheme != "https" or not parts.hostname or parts.username or parts.password
                or parts.query or parts.fragment or "\\" in url or "%" in url
                or any(ord(char) <= 32 or ord(char) >= 127 for char in url)
                or not parts.path.startswith("/") or ".." in parts.path.split("/")):
            raise ValueError("Trusted endpoint must be https://host[:port]/exact/path=IP")
        try:
            ipaddress.ip_address(parts.hostname)
        except ValueError:
            pass
        else:
            raise ValueError("Trusted endpoint must use a hostname (TLS verifies that name)")
        network = ipaddress.ip_network(address, strict=True)
        ip = network.network_address
        if (network.num_addresses != 1 or not ip.is_private or ip.is_loopback or ip.is_link_local
                or ip.is_multicast or ip.is_unspecified or ip.is_reserved
                or (ip.version == 6 and (ip.ipv4_mapped or ip.sixtofour or ip.teredo or ip.is_site_local))):
            raise ValueError("Trusted endpoint address must be one private, non-loopback, non-link-local IP")
        sent = httpx.URL(url)  # match what the HTTP client will send (case, default port, dot segments)
        key = (sent.host, sent.port or 443, sent.raw_path.decode("ascii"))
        result[key] = result.get(key, frozenset()) | {ip}
    return result


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(BACKEND_ROOT.parent / ".env", BACKEND_ROOT / ".env"),
        extra="ignore",
    )
    db_diagnostics: bool = False
    database_url: SecretStr = SecretStr("")
    storage_mode: Literal["local"] = "local"
    storage_path: Path = BACKEND_ROOT / "storage" / "uploads"
    max_upload_mb: int = Field(default=10, ge=1, le=100)
    max_image_pixels: int = Field(default=2_000_000, ge=1)
    max_image_dimension: int = Field(default=8000, ge=1)
    pdf_render_dpi: int = Field(default=140, ge=72, le=400)
    max_pdf_pages: int = Field(default=20, ge=1, le=5000)
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"
    model_gateway_base_url: str = "http://107.129.186.30:62051"
    # Optional same-origin API prefixes, independently verified per service.
    model_gateway_service_prefixes: dict[str, str | None] = Field(default_factory=dict)
    model_gateway_api_key: SecretStr = SecretStr("")
    model_gateway_timeout_seconds: float = Field(default=240, gt=0, le=600)
    model_gateway_max_response_mb: int = Field(default=8, ge=1, le=256)
    ocr_max_concurrent_tasks: int = Field(default=1, ge=1, le=8)
    ocr_max_concurrent_fields: int = Field(default=1, ge=1, le=8)
    ocr_gateway_batch_size: int = Field(default=16, ge=1, le=30)
    ocr_jobs_enabled: bool = True
    ocr_job_max_fields: int = Field(default=MAX_JOB_FIELDS, ge=1, le=JOB_FIELDS_CEILING)
    # Active (queued + running) jobs accepted at once; the worker still runs one job at a time.
    ocr_queue_capacity: int = Field(default=5, ge=1, le=20)
    external_ocr_providers: SecretStr = SecretStr("{}")
    external_ocr_development: bool = False
    # Server environment only (never the UI or database). See trusted_internal_endpoints().
    external_ocr_trusted_endpoints: str = ""
    external_ocr_encryption_keys: SecretStr = SecretStr("")
    _external_provider_sessions: object = PrivateAttr(default=None)
    _external_shared_quota: object = PrivateAttr(default=None)
    mint_ocr_endpoint: str = "/api/v1/ocr-results"
    mint_ocr_engine: str = "custom"
    hutch_crop_endpoint: str = "/api/v1/ocr-results"
    hutch_crop_engine: str = "paddle"
    hutch_full_endpoint: str = ""

    @model_validator(mode="after")
    def release_ceiling(self):
        for name, ceiling in WORKLOAD_LIMITS.items():
            setattr(self, name, min(getattr(self, name), ceiling))
        trusted_internal_endpoints(self.external_ocr_trusted_endpoints)  # invalid value: startup error
        return self

    @property
    def max_job_units(self) -> int:
        return self.ocr_job_max_fields * MAX_JOB_PIPELINES

    @property
    def sqlalchemy_url(self) -> str:
        url = self.database_url.get_secret_value().strip()
        if not url:
            # Native development fallback matches Compose; Neon is selected by DATABASE_URL.
            # SQLite is used only by isolated tests with an explicit URL.
            return "postgresql+psycopg://ocr:ocr_local_dev@127.0.0.1:5432/ocr_benchmark"
        if url.startswith("postgres://"):
            return url.replace("postgres://", "postgresql+psycopg://", 1)
        if url.startswith("postgresql://"):
            return url.replace("postgresql://", "postgresql+psycopg://", 1)
        return url

    def api_key(self, pipeline_id: str) -> str:
        """All benchmark pipelines use the one public Gateway credential."""
        return self.model_gateway_api_key.get_secret_value()
