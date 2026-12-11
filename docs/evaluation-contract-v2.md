# Evaluation Contract v2 (full-image correspondence)

Applies to full-image test cases whose correspondence was confirmed with `contract_version: 2`.
Evaluation Contract v1 is unchanged: every score without a v2 marker is a v1 score and is read and
calculated exactly as before.

## What is scored

1. **Prediction units.** The OCR output is divided into units, and every character of the run's
   stored OCR output is in exactly one unit:
   - the detector boxes, when their text is the complete stored output (`prediction_units: "detector_boxes"`);
   - otherwise the stored OCR lines, without geometry (`prediction_units: "ocr_lines"`). This
     covers a run without boxes, a recognized line that has no box and a box with unusable
     coordinates. Text outside the boxes is never dropped and never attached to a box.
2. **Correspondence.** A person confirms which units belong to which Ground Truth lines. The server
   proposes links from geometry only; recognized text never decides a link. Every unit ends in one
   state: linked, extra by geometry, declared extra by a person, or open. Open units block
   confirmation and are reported by cause: `pending` (a proposal nobody decided), `unresolved` /
   `ambiguous` (geometry cannot choose), `unassigned` (no link, no declaration, no proposal — for
   example a list of links that leaves a box out).
3. **Groups.** The confirmed correspondence is a list of groups in Ground Truth order: a link
   (one or more units against one or more consecutive GT lines; texts joined by one space), a GT
   line without a unit (`missing`), and after them every unit without a GT line (`extra`).

## The score (scoring revision 2)

Each group is scored on its own with the v1 functions (same normalization, same edit distance,
same word tokenizer). The document score adds the counts:

| Value | Definition |
|---|---|
| `character_edits` | sum of the group edit distances |
| `gt_characters` | sum of the group reference lengths = normalized GT characters; line breaks between groups are not characters |
| `cer` | `character_edits / gt_characters` |
| `word_edits`, `gt_words`, `wer` | the same with words |
| empty reference | `0.0` when there are no edits, otherwise `1.0` |
| `exact_match` | every group is an exact match |

Group rates are never averaged. A missing GT line contributes only deletions and an extra unit only
insertions, so the two can never cancel each other, wherever they are in the document.

Worked example: GT `หนึ่ง / สอง / สาม` (5 + 3 + 3 characters); boxes `หนึ่ง` and `สอง` on their
lines and `สาม` far from every line. Groups: 0, 0, 3 deletions (line 3 has no box), 3 insertions
(the far box) → 6 / 11. The text sequences are identical, which is why one edit distance over the
joined text would call this document exact.

The **text-sequence comparison** (stored OCR order against the document GT, no correspondence) is
kept as `sequence_metrics` next to the score. It is a separately named metric and is never the score.

## Stored markers and older v2 scores

A v2 evaluation snapshot carries `contract_version: 2`, `contract_revision: 2` and
`scoring: "correspondence_groups"`.

A v2 snapshot **without** `contract_revision` was stored by scoring revision 1 (one edit distance
over the joined text). It is superseded: it is read as stored, never recalculated silently and never
relabelled. Until someone calculates it again it belongs to no analytics cohort; the dashboards
count it apart (`superseded_results`), the test page and the Excel export label it. A stored v2
correspondence that does not cover the complete OCR output is reported as stale and has to be
confirmed again.

## Readers

Run detail, Error Breakdown, Error Analysis and the Excel export derive their error events from the
same groups, so their counts add up to the stored `character_edits`. Analytics show one cohort at a
time (`contract_version=1` by default, `2` on request) and report how many results were left out.

## Rollback to the release before V3

See [rollback-v3.md](rollback-v3.md).
