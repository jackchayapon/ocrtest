"""Single authoritative answer to "may this pipeline start a NEW OCR execution?".

effective_enabled = pipeline.enabled AND (provider.enabled, for external pipelines).

The pipeline's own ``enabled`` flag is never rewritten when a provider is toggled, so
re-enabling a provider restores exactly the pipelines that were individually enabled.
Already accepted jobs run from their immutable snapshot and are not cancelled here.
"""

from sqlalchemy import select
from sqlalchemy.orm import object_session

from app.core.errors import AppError
from app.db.models import ExternalProvider

PIPELINE_DISABLED = "pipeline_disabled"
PROVIDER_DISABLED = "provider_disabled"
PROVIDER_MISSING = "provider_missing"

MESSAGES = {
    PIPELINE_DISABLED: "Selected pipeline is disabled",
    PROVIDER_DISABLED: "The external provider for this pipeline is disabled",
    PROVIDER_MISSING: "The external provider for this pipeline is unavailable",
}


def provider_states(session, settings=None):
    """Managed providers from the database plus server (environment) providers."""
    states = {pid: enabled for pid, enabled in session.execute(
        select(ExternalProvider.id, ExternalProvider.enabled))}
    if settings is not None:
        from app.integrations.external_ocr import env_providers
        try:
            # Server-registry providers have no enabled column; registration means enabled.
            for pid in env_providers(settings):
                states.setdefault(pid, True)
        except AppError:  # an invalid registry makes those providers unavailable, not the list
            pass
    return states


def unavailable_reason(config, states):
    if not config.enabled:
        return PIPELINE_DISABLED
    if config.execution_mode != "external_api":
        return None
    provider_id = (config.integrated_options or {}).get("provider_id")
    state = states.get(provider_id) if provider_id else None
    if state is None:
        return PROVIDER_MISSING
    return None if state else PROVIDER_DISABLED


def states_for(config, settings=None):
    session = object_session(config)
    return provider_states(session, settings) if session is not None else {}


def require_available(session, settings, configs):
    """Reject a new execution request that names an effectively disabled pipeline."""
    states = provider_states(session, settings) if any(
        c.execution_mode == "external_api" for c in configs) else {}
    for config in configs:
        reason = unavailable_reason(config, states)
        if reason:
            raise AppError(MESSAGES[reason], 409)
