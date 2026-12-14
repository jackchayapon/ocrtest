"""Error alignment is a requested read operation, never a persisted event stream."""
from collections import Counter, defaultdict
from itertools import chain

from sqlalchemy import select

from app.db.models import TestCase as CaseRecord
from app.schemas.contracts import BenchmarkFilters
from app.services.evaluation_snapshot import run_alignment, scored_pairs
from app.services.matrix_service import MatrixService
from app.services.metrics_service import error_events


class ErrorRepository:
    def __init__(self, session):
        self.session = session

    def aggregate(self, filters, limit, offset):
        service = MatrixService(self.session, filters.contract_version)
        cases = service.repository.cases(BenchmarkFilters(pipeline=filters.pipeline,
            category=filters.category, document=filters.document), analytics=True, texts=True, test_case_id=filters.test_case_id)
        groups = defaultdict(lambda: {'count': 0, 'cases': {}})
        # The same (prediction, reference) pair recurs across runs and cases: align and count its
        # errors once per request (nothing is kept after it).
        aligned = {}
        for case, run in service.latest(cases, filters.pipeline):
            if filters.test_case_id and case.id != str(filters.test_case_id):
                continue
            if service.cohort_evaluation(case, run) is None:
                continue
            texts = self.grouped_texts(case, run)
            if texts is not None:
                pass  # Evaluation Contract v2: the errors of the confirmed correspondence groups
            elif case.workflow == 'global' and case.evaluation_mode == 'per_field':
                texts = [(f.ocr_text, f.ground_truth_raw) for f in run.fields if f.confirmed_at and f.evaluation]
            else:
                prediction = run.raw_text if filters.text_kind == 'raw' and run.raw_text is not None else run.final_text
                texts = [(prediction, case.ground_truth_raw)]
            for prediction, truth in texts:
                pair = (prediction or '', truth or '')
                counted = aligned.get(pair)
                if counted is None:
                    counted = aligned[pair] = Counter(
                        (event['error_type'], event['ground_truth_unit'], event['ocr_unit'])
                        for event in chain.from_iterable(error_events(*pair, levels=(filters.error_level,)))
                        if event['error_level'] == filters.error_level
                        and not (filters.error_type and event['error_type'] != filters.error_type))
                for unit_key, count in counted.items():
                    g = groups[(run.pipeline_id, *unit_key)]
                    g['count'] += count
                    g['cases'][case.id] = case
        ordered = sorted(groups, key=lambda k: (-groups[k]['count'], tuple(v or '' for v in k)))
        items = []
        for key in ordered[offset:offset + limit]:
            group = groups[key]
            items.append(dict(pipeline_id=key[0], error_type=key[1], ground_truth_unit=key[2],
                ocr_unit=key[3], count=group['count'], test_case_count=len(group['cases']),
                cases=[dict(id=c.id, document_id=c.document_id, filename=c.document.filename,
                    page_number=c.page_number, categories=[t.code for t in c.categories])
                    for c in sorted(group['cases'].values(), key=lambda c: c.id)[:20]]))
        return dict(total=len(groups), items=items, limit=limit, offset=offset,
                    **service.cohort_report())

    def grouped_texts(self, case, run):
        """The (prediction, reference) groups a v2 evaluation was scored from, so the error events
        add up to the stored edit counts; None for every other evaluation (unchanged path)."""
        if case.workflow != 'global':
            return None
        if case.evaluation_mode == 'per_field':
            snapshots = [f.evaluation for f in run.fields if f.confirmed_at and f.evaluation]
        else:
            snapshots = [run.document_evaluation]
        if not any((s or {}).get('contract_version') == 2 for s in snapshots):
            return None
        alignment = self.session.scalar(select(CaseRecord.full_image_alignment).where(CaseRecord.id == case.id))
        return scored_pairs(snapshots[0], run_alignment(alignment, run.id))
