"""Explicit current-schema catalog for historical workflow regression tests.

Names/IDs are test aliases, not startup defaults. All execution uses the real
dynamic adapters and registered model paths; no manager or inference patches.
"""
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from sqlalchemy import select

from app.db.models import OCRModel, PipelineConfig

CATALOG_EPOCH = datetime(2020, 1, 1, tzinfo=timezone.utc)


def register_catalog(client):
    """Create the declared catalog, or put an existing one back to its declaration.

    The browser suite legitimately edits these rows (saving "Mint Custom OCR" in the settings
    editor turns a custom integrated pipeline into DET + REC, which is the editor's documented
    behaviour). On a database reused by a later run the old ``skip when present`` logic left
    that edit in place, so the next run started from a different catalog than the one the
    tests describe. Re-asserting the declaration at start-up makes every run begin from the
    same state without resetting any other data.
    """
    with client.app.state.database.session_factory() as session:
        def model(kind, version, variant=None):
            stem = 'text-detection' if kind == 'det' else 'text-recognition'
            query = f'version={version}' + (f'&model={variant}' if variant else '')
            values = dict(name=f'Test {kind} V{version}', kind=kind, source='custom',
                          version=str(version), weight=variant or 'baseline',
                          single_path=f'/api/v1/{stem}s?{query}',
                          batch_path=f'/api/v1/{stem}-batches?{query}')
            # Reuse an identical registration from an earlier start-up instead of adding a
            # duplicate on every launch against the same database.
            item = session.scalars(
                select(OCRModel).filter_by(**values).order_by(OCRModel.id).limit(1)
            ).first()
            if item is None:
                item = OCRModel(id=str(uuid4()), **values)
                session.add(item)
            return item
        det, rec = model('det', 6), model('rec', 5)
        ft_det, ft_rec = model('det', 6, 'thai_ft_v2'), model('rec', 6, 'thai_ft_v2')
        rec_only = model('rec', 5, 'thai_ft_v2')
        specs = [
            ('mint', 'Mint Custom OCR', 'custom', 'integrated', None, None),
            ('hutch_crop', 'Hutch Crop', 'official', 'integrated', None, None),
            ('hutch_full', 'Hutch Full', 'official', 'integrated', None, None),
            ('benchmark', 'Benchmark', 'custom', 'det_rec', det, rec),
            ('thai_ft_v2', 'Thai FT v2', 'custom', 'det_rec', ft_det, ft_rec),
            ('hutch_fine_tune_v2', 'Hutch fine tune v2', 'custom', 'rec', None, rec_only),
        ]
        for index, (pid, name, source, mode, detector, recognizer) in enumerate(specs):
            query = {'engine': 'custom' if source == 'custom' else 'paddle'}
            endpoint, field = '/api/v1/ocr-results', 'image'
            if mode != 'integrated':
                selected = detector or recognizer
                endpoint, encoded_query = selected.batch_path.split('?')
                query = dict(pair.split('=') for pair in encoded_query.split('&'))
                field = 'images'
            declared = dict(
                name=name, source=source, execution_mode=mode, enabled=True, engine='dynamic',
                endpoint=endpoint, query_params=query, request_format='multipart',
                file_field_name=field, det_model=detector, rec_model=recognizer,
                integrated_options={'paddle_model_defaults': True} if source == 'official'
                else {'version': '6', 'det_weight': 'baseline', 'rec_weight': 'baseline'}
                if mode == 'integrated' else None,
                # The application lists pipelines by (created_at, pipeline_id). Rows registered
                # in one burst can share a clock tick (coarse timers on Windows), which would
                # let the alphabetical tie-break reorder them. Pin a strictly increasing
                # timestamp so the catalog order is the declared order on every platform.
                created_at=CATALOG_EPOCH + timedelta(seconds=index),
            )
            existing = session.scalar(select(PipelineConfig).where(PipelineConfig.pipeline_id == pid))
            if existing is None:
                session.add(PipelineConfig(pipeline_id=pid, **declared))
                continue
            for key, value in declared.items():
                setattr(existing, key, value)
        session.commit()
