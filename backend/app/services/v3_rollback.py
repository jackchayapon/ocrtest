"""Rollback to the release before V3 (fd5e43c): withdraw and restore Evaluation Contract v2 results.

The release before V3 has one evaluation contract. It can read everything V3 stores for v1
evaluations (aligned snapshots carry the text copies its readers need, see
``evaluation_snapshot``), but it cannot represent a v2 result: its analytics would average the v2
score with v1 scores and its detail views would recompute a v1 number from the v2 texts. A v2
result therefore must not be visible to that release.

``withdraw`` moves every v2 result out of the tables into a backup document and leaves the run
"not evaluated": the stored OCR output, the Ground Truth and every v1 result are untouched.
``restore`` puts the withdrawn results back after returning to V3, but only where nothing changed
in between (same OCR output, same Ground Truth, still not evaluated, no new correspondence);
everything else is reported and left as it is. Both are explicit operator actions
(``python -m app.services.v3_rollback``, see docs/rollback-v3.md); nothing in the application
calls them, and without ``--apply`` they only count.
"""
import argparse
import hashlib
import json
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm.attributes import flag_modified

from app.db.models import Metric, PipelineRun, now
from app.db.models import TestCase as CaseRecord

FORMAT = "ocrlab-v3-rollback-backup/1"


def _digest(text):
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def _is_v2(snapshot):
    return isinstance(snapshot, dict) and snapshot.get("contract_version") == 2


def _fingerprint(case, run):
    return dict(final_text=_digest(run.final_text), ground_truth=_digest(case.ground_truth_raw),
                fields={f.id: _digest(f.ocr_text) for f in run.fields})


def find(session):
    """[(case, run)] holding an Evaluation Contract v2 correspondence or score."""
    found = []
    for case in session.scalars(select(CaseRecord).where(CaseRecord.workflow == "global")):
        alignments = case.full_image_alignment or {}
        for run in case.runs:
            if (_is_v2(alignments.get(str(run.id))) or _is_v2(run.document_evaluation)
                    or any(_is_v2(f.evaluation) for f in run.fields)):
                found.append((case, run))
    return found


def summary(session):
    """Counts only: no text, no identifiers."""
    found = find(session)
    return dict(test_cases=len({case.id for case, _ in found}), runs=len(found),
                scored=sum(bool(run.document_evaluation) or any(f.evaluation for f in run.fields) for _, run in found))


def withdraw(session):
    """Remove every v2 correspondence and score; returns the backup document to keep."""
    entries = []
    for case, run in find(session):
        alignments = dict(case.full_image_alignment or {})
        entries.append(dict(
            test_case_id=case.id, run_id=run.id, fingerprint=_fingerprint(case, run),
            alignment=alignments.get(str(run.id)), document_evaluation=run.document_evaluation,
            metrics=[dict(text_kind=m.text_kind, cer=m.cer, wer=m.wer, exact_match=m.exact_match,
                          created_at=m.created_at.isoformat() if m.created_at else None) for m in run.metric_records],
            fields=[dict(id=f.id, evaluation=f.evaluation, ground_truth_raw=f.ground_truth_raw,
                         ground_truth_normalized=f.ground_truth_normalized,
                         confirmed_at=f.confirmed_at.isoformat() if f.confirmed_at else None) for f in run.fields]))
        if str(run.id) in alignments:
            del alignments[str(run.id)]
            case.full_image_alignment = alignments or None
            flag_modified(case, "full_image_alignment")
        # The same state as after clearing a correspondence: not evaluated, to be calculated again.
        run.document_evaluation = None
        run.metric_records.clear()
        for field in run.fields:
            field.evaluation = None
            field.confirmed_at = None
    session.flush()
    return dict(format=FORMAT, withdrawn_at=now().isoformat(), entries=entries)


def restore(session, backup):
    """Put withdrawn v2 results back where nothing changed since; returns what was done per run."""
    if backup.get("format") != FORMAT:
        raise ValueError("Not a V3 rollback backup")
    report = []
    for entry in backup["entries"]:
        run = session.get(PipelineRun, entry["run_id"])
        case = session.get(CaseRecord, entry["test_case_id"])
        if run is None or case is None or run.test_case_id != case.id:
            report.append(dict(run_id=entry["run_id"], restored=False, reason="run or test case no longer exists"))
            continue
        alignments = dict(case.full_image_alignment or {})
        if _fingerprint(case, run) != entry["fingerprint"]:
            reason = "OCR output or Ground Truth changed"
        elif run.document_evaluation or run.metric_records or any(f.evaluation for f in run.fields):
            reason = "evaluated again after the withdrawal"
        elif str(run.id) in alignments:
            reason = "a correspondence was confirmed after the withdrawal"
        else:
            reason = None
        if reason:
            report.append(dict(run_id=run.id, restored=False, reason=reason))
            continue
        if entry["alignment"] is not None:
            alignments[str(run.id)] = entry["alignment"]
            case.full_image_alignment = alignments
            flag_modified(case, "full_image_alignment")
        run.document_evaluation = entry["document_evaluation"]
        for metric in entry["metrics"]:
            run.metric_records.append(Metric(
                text_kind=metric["text_kind"], cer=metric["cer"], wer=metric["wer"], exact_match=metric["exact_match"],
                **({"created_at": datetime.fromisoformat(metric["created_at"])} if metric["created_at"] else {})))
        stored = {f["id"]: f for f in entry["fields"]}
        for field in run.fields:
            if field.id in stored:
                saved = stored[field.id]
                field.evaluation = saved["evaluation"]
                field.ground_truth_raw = saved["ground_truth_raw"]
                field.ground_truth_normalized = saved["ground_truth_normalized"]
                field.confirmed_at = datetime.fromisoformat(saved["confirmed_at"]) if saved["confirmed_at"] else None
        report.append(dict(run_id=run.id, restored=True, reason=None))
    session.flush()
    return report


def main(argv=None, settings=None):
    parser = argparse.ArgumentParser(
        prog="python -m app.services.v3_rollback",
        description="Withdraw or restore Evaluation Contract v2 results around a rollback to the release before V3. "
                    "Uses the application's database settings. Prints counts only.")
    parser.add_argument("action", choices=("status", "withdraw", "restore"))
    parser.add_argument("--backup", help="backup file written by withdraw and read by restore")
    parser.add_argument("--apply", action="store_true", help="write the change; without it nothing is modified")
    args = parser.parse_args(argv)
    if args.action != "status" and not args.backup:
        parser.error("--backup is required")
    from pathlib import Path

    from app.core.config import Settings
    from app.db.database import Database
    with Database(settings or Settings()).session_factory() as session:
        if args.action == "status":
            print(json.dumps(summary(session)))
        elif args.action == "withdraw":
            path = Path(args.backup)
            if args.apply and path.exists():
                parser.error("the backup file already exists; choose a new path")
            backup = withdraw(session)
            if args.apply:
                path.write_text(json.dumps(backup, ensure_ascii=False), encoding="utf-8")  # before the commit
                session.commit()
            print(json.dumps(dict(applied=args.apply, withdrawn_runs=len(backup["entries"]))))
        else:
            report = restore(session, json.loads(Path(args.backup).read_text(encoding="utf-8")))
            if args.apply:
                session.commit()
            reasons = {}
            for item in report:
                if not item["restored"]:
                    reasons[item["reason"]] = reasons.get(item["reason"], 0) + 1
            print(json.dumps(dict(applied=args.apply, restored=sum(item["restored"] for item in report),
                                  skipped=reasons), ensure_ascii=False))
        if not args.apply:
            session.rollback()


if __name__ == "__main__":
    main()
