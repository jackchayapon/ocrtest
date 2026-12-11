# Rolling back from V3 to the release before it (`fd5e43c`)

V3 has no schema migration, so a rollback is a redeploy of the previous backend and frontend
images. This page covers the data V3 writes and what the previous release does with it.

## What the previous release can and cannot read

| Rows written by V3 | Under `fd5e43c` |
|---|---|
| Evaluations without a confirmed full-image correspondence | Read as before. |
| Evaluations scored through a v1 correspondence | Read as before, same numbers. The snapshot still carries the `prediction`, `ground_truth_raw`, `line_confidences` (and per Field `prediction`, `source_ground_truth`) copies that `fd5e43c` reads. V3 keeps writing them for one release for this reason. |
| Evaluation Contract v2 correspondence | Treated as "not confirmed" (`fixed_gt` is false): the alignment review asks for a confirmation and Calculate answers 409. It is never scored with the v1 rule. |
| Evaluation Contract v2 score | **Cannot be represented.** The previous release has one contract and no cohorts. Without step 2 below its error summary reports the scope as unavailable and the Excel export answers 409, but its analytics averages would include the v2 number as if it were v1, and its detail page would show a v1 number recomputed from the v2 texts. |

Nothing crashes in either case. The v2 scores must be withdrawn so they are not mixed into v1
numbers.

## Procedure

Run the commands with the **V3** backend image (the tool is `app/services/v3_rollback.py`), with
the application's own database settings. Each command prints counts only. Without `--apply`
nothing is changed.

1. **Count** the v2 results:

   ```
   python -m app.services.v3_rollback status
   ```

   If `runs` is 0, skip steps 2 and 5.

2. **Withdraw** the v2 results (dry run first, then apply), before the previous release serves
   traffic:

   ```
   python -m app.services.v3_rollback withdraw --backup /path/v2-backup.json
   python -m app.services.v3_rollback withdraw --backup /path/v2-backup.json --apply
   ```

   For every run with a v2 correspondence or score this removes the correspondence, the
   evaluation snapshots and the metric record, leaving the run "not evaluated" (the same state as
   after "clear correspondence"). The stored OCR output, the Ground Truth and every v1 result are
   not touched. Everything removed is written to the backup file first. **Keep the backup file**:
   it contains OCR and Ground Truth text and is the only copy of the withdrawn results.

3. **Deploy the previous release**, backend before frontend.

4. **Check** under the previous release: evaluation report, Excel export and error summary of a
   test case that was evaluated under V3 through a v1 correspondence; the dashboard averages.
   A withdrawn run shows as not evaluated. It may be confirmed and calculated again with the v1
   editor; that result is an ordinary v1 result.

5. **After returning to V3**, restore (dry run first):

   ```
   python -m app.services.v3_rollback restore --backup /path/v2-backup.json
   python -m app.services.v3_rollback restore --backup /path/v2-backup.json --apply
   ```

   A run is restored only if nothing changed since the withdrawal: same OCR output, same Ground
   Truth, still not evaluated, no new correspondence. Any other run is left as it is and counted
   under `skipped` with the reason; confirm and calculate it again in the application.

## Limits

- Step 2 modifies evaluation data. It is an operator action for an actual rollback; nothing in
  the application runs it.
- Between a rollback without step 2 and a later step 2, the previous release's averages contain
  v2 numbers. Do step 2 first.
- Results the previous release writes while it is deployed are v1 results and stay as they are
  after returning to V3.
- A v2 score calculated by the first V3 candidate (`c86cb8e`, scoring revision 1, never deployed)
  is withdrawn and restored like any other v2 score; V3 itself keeps it out of both cohorts until
  it is calculated again (see [evaluation-contract-v2.md](evaluation-contract-v2.md)).

## How this was verified

One PostgreSQL database, the real `fd5e43c` application and the V3 application taking turns:

1. `fd5e43c` creates a v1-aligned case and an unaligned case and reads them.
2. V3 starts on that database (Alembic: nothing to do) and reads the same rows: same scores,
   same Excel summary row, same error summary.
3. V3 creates a v1-aligned case and a v2 case; stored scores equal the hand-counted values.
4. `fd5e43c` reads everything without step 2: no 5xx; the v1-aligned V3 row is `ready` with the
   same numbers; the v2 row is `alignment_unavailable` / Excel 409; the alignment review answers.
   Then step 2 is run.
5. `fd5e43c` reads everything again: reports, Excel and error summaries of all v1 rows unchanged;
   the v2 run is not evaluated; the averages no longer contain the v2 number.
6. V3 restores from the backup and reads everything: identical to step 3 (report members compared
   by hash, export time excluded).

The same sequence against `c86cb8e` reproduces the original defect (seven endpoints answer 500 in
step 4). `backend/tests/test_v31_rollback_compatibility.py` keeps the key shape, the withdrawal and
the restore under test in CI; it runs the `fd5e43c` reader expressions, not the `fd5e43c`
application, so the six-step run above has to be repeated when a snapshot writer changes.
