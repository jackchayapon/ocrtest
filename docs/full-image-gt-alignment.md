# Full-image GT / DET identity check

Opening the GT position check automatically loads the GT prefill rectangles and compares them with the selected pipeline. No separate initialization or check button is required. Changing pipeline automatically checks that pipeline.

The preview shows GT and pipeline images side by side. GT IDs, text, order and rectangles are fixed. Neither image allows drawing, moving, resizing, deleting or adding rectangles. Select two boxes on the **pipeline** side and swap their Field IDs. This exchanges the pipeline-box-to-GT-ID assignments only; all coordinates and GT references remain identical. Initially pipeline IDs follow the saved detector order. Red marks assignments that disagree with the reference geometry. The check updates automatically after a swap. Fields without rectangles remain present and cannot be assigned fabricated geometry.

The save API rejects changes to GT IDs, order, text or rectangles against the canonical GT references. Confirmations created by the earlier editable-GT implementation require reconfirmation before recalculation. Stored OCR output and detector order remain untouched; saved pipeline assignments determine evaluation order.

The frontend validates saved rectangle coordinates numerically, independent of JSON object key ordering (including PostgreSQL JSONB serialization), so reopening the editor restores saved Field IDs instead of reverting to detector order. The inspection entry point sits inside the full-image GT form. Its normal preview displays the canonical GT DET rectangles in a light color; selecting a Sub-field focuses its corresponding rectangle, and clicking a rectangle selects that Sub-field. The form shows the saved coordinates. Missing GT coordinates remain unavailable rather than borrowing Pipeline geometry.

The paired preview uses one shared toolbar for zoom, actual size, fit/reset and Field-label visibility. Both viewers share the same image-space center and scale, including wheel zoom and background dragging from either side. Drag blank image space to pan both views; click a Field box to select it without moving its rectangle. Document previews now use combined select/background-pan navigation by default, with drawing still a separate explicit tool.

Pipeline readiness is grouped into passed and needs-review panels. On wide screens, the two previews and Field-ID editor occupy three columns; smaller screens stack them. Tags identify unchanged IDs, changed IDs (relative to original detector order), and locked empty placeholders. After the last required confirmation in a pending calculation, a separate popup offers to calculate scores immediately. Confirmed text-only or missing-box cases are described as confirmed limitations, not as complete geometric matches.

Both ROI and full-image calculation show a blocking loading screen with elapsed time and completed-step progress. ROI has save/evaluate steps; full-image adds alignment review. The synchronous evaluation endpoint does not publish within-evaluation progress, so the bar remains at the last completed step until its response arrives. It does not simulate a percentage of characters compared. Errors dismiss the loading screen and preserve the editor for retry.

When a pipeline has fewer DET boxes than the GT and GT geometry is available, initialization matches geometry to locate gaps instead of assigning by index. Each missing reference gets a yellow, dashed, locked placeholder on the pipeline preview at the GT position. Its label explains that it exists only for alignment, not as a detector result. It is excluded from swap controls and raw OCR boxes. A 25-field GT with 24 matching detections therefore has 25 comparison slots, including an empty slot at the missing position. Subsequent IDs retain their GT numbers. Saved placeholders have empty text and no confidence; line CER/WER counts missing text as deletions. The API rejects attempts to assign an actual box into a locked missing slot. Extra OCR detections are still retained and counted; they are never discarded to force equal counts. Without GT geometry the system cannot infer the location of a missing box.

Confirming persists the correspondence per run in `test_cases.full_image_alignment`. Normal GT evaluation uses it for prediction grouping, CER/WER, line confidence, results and exports. Missing predictions remain empty, extras count as insertions, and raw OCR text is untouched. Editing the underlying GT requires reconfirmation. A fresh OCR run does not inherit old assignments. A pipeline whose DET text omits characters present in its full OCR output cannot confirm correspondence, avoiding silent loss of text from scoring.

GT coordinates come from saved prefill metadata or the original job checkpoint, never from the pipeline being tested. New direct and incremental runs retain compact prefill text/rectangles. Older checkpoints that discarded those rectangles cannot support a geometric check; the UI explicitly reports missing GT geometry and preserves the existing text comparison.

The additive migration from the initial implementation remains required:

```powershell
cd backend
.venv/Scripts/python.exe -m alembic upgrade head
```

The old experimental inspector and its button have been removed from the evaluation screen. The GT page is the only alignment editor.

Full-image calculation first saves GT and checks all latest successful pipelines using `/alignment-review`. Complete matching geometry passes automatically. A mismatch opens the GT alignment dialog on the first failing pipeline and prevents evaluation; the dialog displays green checks for ready pipelines and red statuses for those requiring work. Calculation sends `require_spatial_review` so the backend rechecks immediately before updating scores.

Missing/extra boxes require explicit confirmation even when automatic matching is unambiguous. Confirmed placeholders remain empty for scoring. Missing GT or DET geometry is not labelled a geometric match: the user must explicitly confirm text-only evaluation of the original OCR output. Such confirmation is labelled as text-only in the pipeline status. Changes to GT or old correspondence invalidate previous confirmation.

## Pair by position

Gateway pipelines store their regions in visual row order (top to bottom, left to right within a row), whatever order the upstream listed them in; external API pipelines keep the model's order. GT references use the same row order. When the detector found at least as many boxes as the GT has lines, the editor starts from that stored order: box *n* carries Field ID *n*. One extra or split region therefore shifts every later pair, and an external pipeline that lists the same lines in another order opens with every pair red.

Swapping cannot repair all of these. A swap exchanges the Field IDs of two boxes, so it can never give two boxes the same Field (a line detected as two regions), and it can never leave a box without a Field unless another box already has none. Before this action existed, such a pipeline could not be confirmed, and because scoring requires every pipeline of the case to pass the review, the case could not be scored.

**จับคู่ตามตำแหน่งให้อัตโนมัติ** asks the server's matcher for its own pairing (the same `POST /spatial-comparison` call with no overrides, the rule already used when a pipeline has fewer boxes than the GT) and proposes that pairing as the Field ID of every box. It is offered only while at least one pair is out of position, both sides have geometry, and the pipeline does not have fewer boxes than the GT.

- Nothing is saved. The proposal is an unsaved edit like a manual swap: it must be confirmed with the existing confirm button, and "ยกเลิกการสลับ" restores the previous assignments.
- A box that covers more than one GT Field is never guessed. Every other box is paired, that box is left without an assignment, the note says how many are left, and confirmation stays disabled until the user assigns them (next section).
- A box that covers no GT Field becomes unpaired and the GT line it would have taken by index becomes a locked empty placeholder. The note names both counts before anything is saved. Unpaired text still counts as insertions and the uncovered line as deletions: no region and no line leaves the score.
- The matcher, the 0.5 overlap threshold, the gate that decides whether a pipeline passes without review, and every metric are unchanged. `backend/tests/test_full_image_evaluation_contract.py` pins that adopting the matcher's pairing as overrides yields the same rows and scores as the matcher itself, and that evaluation scores exactly the confirmed pairing.

## A region that covers several GT lines

When one detected region overlaps two or more GT Fields by at least half, the matcher reports it as ambiguous and no score is claimed. The box list shows such a box as "รอเลือก Field" with a choice of the Fields it covers and "ไม่จับคู่ (นับเป็นกรอบเกิน)". The choice is one ordinary override for that box. A region is compared with one Field only: the other line it covers then has no region and is shown as a locked empty Field, which has to be confirmed like any other gap.

Under the current contract this is scored as follows, and `frontend/tests/journey-full-image.spec.ts` pins it on the real stack: the whole-page score is unaffected (every character is present in reading order), while per line the chosen Field carries the other line's text as insertions and the other Field counts as missing. Scoring a merged region against the lines it covers as one unit would change stored meanings and is part of the proposed contract v2, not of this editor.

Before this choice existed the only way out was accidental: any swap of two other boxes turned the undecided region into an unpaired one without saying so. A swap now leaves it undecided.

## Evaluation contract v1

`backend/tests/test_full_image_evaluation_contract.py` records what full-image scores mean today, with synthetic references of known geometry and known edit counts: pairing follows position for every detection order; equal texts are paired by position, not by text; a missing region counts every reference character as a deletion; an extra region is kept and counted as insertions; a region whose recognition failed stays in the score; parts of a split line are joined in stored order; one region over two references claims no score until resolved; a region overlapping its reference by less than half is not paired. Changing any expectation in that file changes the meaning of stored results and needs a new contract version with a compatibility plan.

## Full-stack journey fixture

`frontend/tests/fixtures/journey-full-image.png` is a synthetic page of five lines at known positions. In the E2E backend (`backend/tests/e2e_app.py`) the test-only upstream of `backend/tests/journey_fixture.py` recognises that page by a colour mark and answers as a detector with a known behaviour, chosen by the model a custom pipeline asks for: a missing region, a misread character, a split line, a stray region, two lines in one region, a region whose recognition returned nothing. Every other image still gets the fixed answer the rest of the suite relies on. `frontend/tests/journey-full-image.spec.ts` drives upload, full-image layout, OCR jobs, GT draft, alignment, confirmation, scoring and the comparison summary through the browser against the real backend and PostgreSQL, and checks the scores against values worked out from the five lines. No model is called.
