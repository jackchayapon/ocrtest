"""The regression catalog must be the declared one at the start of every run."""
from sqlalchemy import func, select

from app.db.models import OCRModel, PipelineConfig
from tests.catalog_fixture import register_catalog

DECLARED = {
    'mint': ('custom', 'integrated'),
    'hutch_crop': ('official', 'integrated'),
    'hutch_full': ('official', 'integrated'),
    'benchmark': ('custom', 'det_rec'),
    'thai_ft_v2': ('custom', 'det_rec'),
    'hutch_fine_tune_v2': ('custom', 'rec'),
}


def snapshot(session):
    rows = session.scalars(select(PipelineConfig).order_by(PipelineConfig.created_at)).all()
    return [(row.pipeline_id, row.name, row.source, row.execution_mode, row.enabled, row.endpoint,
             row.query_params, row.file_field_name, row.integrated_options,
             row.det_model.batch_path if row.det_model else None,
             row.rec_model.batch_path if row.rec_model else None) for row in rows]


def test_catalog_is_restored_after_a_settings_edit_on_a_reused_database(client, registered_catalog):
    factory = client.app.state.database.session_factory
    with factory() as session:
        declared = snapshot(session)
        models = session.scalar(select(func.count()).select_from(OCRModel))
    assert [row[0] for row in declared] == list(DECLARED)
    assert {row[0]: (row[2], row[3]) for row in declared} == DECLARED

    # What saving "Mint Custom OCR" in the settings editor does: custom integrated -> DET + REC.
    with factory() as session:
        models_by_kind = {
            kind: session.scalars(
                select(OCRModel.id).filter_by(kind=kind, source='custom', weight='baseline')
            ).first()
            for kind in ('det', 'rec')
        }
    saved = client.put('/api/pipelines/mint/definition', json={
        'name': 'Renamed by a test', 'source': 'custom', 'execution_mode': 'det_rec',
        'det_model_id': models_by_kind['det'], 'rec_model_id': models_by_kind['rec'],
        'enabled': False,
    })
    assert saved.status_code == 200, saved.text
    assert saved.json()['execution_mode'] == 'det_rec'
    with factory() as session:
        assert snapshot(session) != declared

    register_catalog(client)

    with factory() as session:
        assert snapshot(session) == declared
        # Restarting on the same database must not pile up duplicate model registrations.
        assert session.scalar(select(func.count()).select_from(OCRModel)) == models
