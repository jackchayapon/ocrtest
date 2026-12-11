"""Read-only geometric comparison. Never reorder persisted OCR or overwrite GT."""
import math
from collections import Counter

from app.core.errors import AppError
from app.services.field_service import compact_comparison


def detection_boxes(run):
    boxes = []
    for field in sorted(run.fields, key=lambda f: f.field_index):
        for index, raw in enumerate((field.diagnostics or {}).get("boxes", [])):
            bbox = raw.get("bbox") if isinstance(raw, dict) else None
            if (not isinstance(bbox, list) or len(bbox) != 4
                    or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in bbox)
                    or bbox[2] <= bbox[0] or bbox[3] <= bbox[1]):
                continue
            boxes.append(dict(id=f"{field.id}:{index}", bbox=bbox, text=raw.get("text") or "",
                              order=len(boxes) + 1))
    return boxes


def text_lines(run):
    """v2 without detector geometry (C2-5): the stored OCR lines in stored order, no coordinates."""
    lines = (run.final_text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    return [dict(id=f"line:{index}", bbox=None, text=text, order=index + 1)
            for index, text in enumerate(lines) if text.strip()]


def covers_output(run, units):
    """True when ``units`` carry the complete stored OCR output of the run (whitespace aside)."""
    return Counter("".join((run.final_text or "").split())) == Counter(
        "".join("".join((unit["text"] or "").split()) for unit in units))


def prediction_units(run, boxes):
    """The OCR output that Evaluation Contract v2 puts into correspondence, and where it is from.

    Every character of the stored OCR output has to be in exactly one unit. The detector boxes are
    the units when their text is the complete output. Otherwise (a recognized line without a box, a
    box with unusable coordinates, no boxes at all) the units are the stored OCR lines, without
    geometry: text outside the boxes cannot be attached to a box without inventing a boundary, and
    scoring the boxes alone would drop it.
    """
    if boxes and covers_output(run, boxes):
        return boxes, "detector_boxes"
    return text_lines(run), "ocr_lines"


def check_limits(units):
    if len(units) > 128 or sum(len(unit["text"]) for unit in units) > 32768:
        raise AppError("Spatial comparison exceeds document limits", 422)


def overlap(a, b):
    intersection = max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))
    small = min((a[2]-a[0])*(a[3]-a[1]), (b[2]-b[0])*(b[3]-b[1]))
    return intersection / small if small > 0 else 0


def compare_spatial(case, data):
    run = next((r for r in case.runs if str(r.id) == str(data.run_id) and not r.archived), None)
    if run is None:
        raise AppError("Pipeline run not found in this test case", 404)
    if run.status != "success":
        raise AppError("Choose a successful OCR run", 422)
    width, height = case.page_width or case.document.width, case.page_height or case.document.height
    refs = data.references
    if any(r.roi and (r.roi.x2 > width or r.roi.y2 > height) for r in refs):
        raise AppError("Reference box exceeds image bounds", 422)
    boxes = detection_boxes(run)
    check_limits(boxes)
    if data.contract_version == 2:
        units, source = prediction_units(run, boxes)
        check_limits(units)  # the stored OCR lines are bounded exactly like detector boxes
        return compare_v2(run, refs, units, data, source=source, detector_boxes=len(boxes))
    ref_ids, box_ids = {r.id for r in refs}, {b["id"] for b in boxes}
    if any(o.box_id not in box_ids or o.reference_id is not None and o.reference_id not in ref_ids for o in data.overrides):
        raise AppError("Unknown box or reference in override", 422)
    overrides = {o.box_id: o.reference_id for o in data.overrides}
    groups = {r.id: [] for r in refs}
    matches = []
    for box in boxes:
        candidates = [dict(reference_id=r.id, overlap=overlap(box["bbox"], list(r.roi.model_dump().values()))) for r in refs if r.roi]
        candidates = sorted((c for c in candidates if c["overlap"] >= .5), key=lambda c: -c["overlap"])
        manual = box["id"] in overrides
        target = overrides[box["id"]] if manual else candidates[0]["reference_id"] if len(candidates) == 1 else None
        status = "manual" if manual and target else "extra" if manual or not candidates else "ambiguous" if len(candidates) > 1 else "matched"
        matches.append({**box, "reference_id": target, "status": status, "candidates": candidates})
        if target:
            groups[target].append(box)
    ambiguous = [m for m in matches if m["status"] == "ambiguous"]
    extras = [m for m in matches if m["status"] == "extra"]
    unresolved_refs = {c["reference_id"] for m in ambiguous for c in m["candidates"]}
    rows = []
    for index, ref in enumerate(refs):
        group = groups[ref.id]
        # Reading order within a split reference is retained, not text-matched.
        prediction = " ".join(b["text"] for b in group)
        status = "ambiguous" if ref.id in unresolved_refs else "missing" if not group else "split" if len(group) > 1 else "matched"
        rows.append(dict(id=ref.id, order=index+1, ground_truth=ref.text, prediction=prediction,
                         model_orders=[b["order"] for b in group], status=status,
                         metrics=compact_comparison(prediction, ref.text) if data.confirmed_gt and status != "ambiguous" and boxes else None))
    ranks = {r.id: index for index, r in enumerate(refs)}
    ordered = [m for m in matches if m["reference_id"] is not None]
    inversions = [dict(first=a["id"], second=b["id"], first_order=a["order"], second_order=b["order"])
                  for i, a in enumerate(ordered) for b in ordered[i+1:]
                  if ranks[a["reference_id"]] > ranks[b["reference_id"]]]
    reference = "\n".join(r.text for r in refs)
    # Count extras as insertions; exclude unresolved comparisons rather than inventing matches.
    positioned = "\n".join([r["prediction"] for r in rows] + [m["text"] for m in extras])
    return dict(run_id=str(run.id), geometry_available=bool(boxes), rows=rows, matches=matches,
                inversions=inversions, order_complete=bool(boxes) and not ambiguous and not extras and all(groups.values()),
                missing=sum(r["status"] == "missing" for r in rows), extra=len(extras), ambiguous=len(ambiguous),
                stored_order_metrics=compact_comparison(run.final_text or "", reference) if data.confirmed_gt else None,
                spatial_metrics=compact_comparison(positioned, reference) if data.confirmed_gt and boxes and not ambiguous else None,
                gt_confirmed=data.confirmed_gt,
                order_source="stored_ocr_order", overlap_threshold=.5)


def v2_links(refs, boxes, data):
    """Links to score under v2: the request's links (basis decided here), or the geometry-certain
    links when the request sends no list. Returns (references, links, proposal_result)."""
    from app.services import alignment_v2
    references = [dict(id=r.id, text=r.text, roi=r.roi.model_dump() if r.roi else None) for r in refs]
    proposed = alignment_v2.propose(references, boxes)
    if data.links is not None:
        links = []
        for link in data.links:
            item = dict(box_ids=list(link.box_ids), reference_ids=list(link.reference_ids))
            item["basis"] = alignment_v2.classify_basis(item, proposed)
            boxes_n, refs_n = len(item["box_ids"]), len(item["reference_ids"])
            item["kind"] = ("merge_split" if boxes_n > 1 and refs_n > 1 else "merge" if refs_n > 1
                            else "split" if boxes_n > 1 else "one_to_one")
            links.append(item)
    else:
        links = proposed["links"]
    alignment_v2.validate_links(links, references, boxes)
    box_ids = {b["id"] for b in boxes}
    linked = {b for link in links for b in link["box_ids"]}
    if any(b not in box_ids for b in data.extra_box_ids):
        raise AppError("Unknown box in declared extra boxes", 422)
    if linked & set(data.extra_box_ids):
        raise AppError("A detected box cannot be both linked and declared extra", 422)
    return references, links, proposed


def compare_v2(run, refs, boxes, data, *, source="detector_boxes", detector_boxes=0):
    """Evaluation Contract v2 preview: proposals, the links that would be scored and the units.

    ``boxes`` are the prediction units (``prediction_units``). Every unit ends in exactly one
    state: linked, declared extra by a person, extra by geometry (no GT line near it), or still open.
    Open units are reported by cause and block confirmation:

    * ``pending``    a proposal that nobody has accepted or rejected
    * ``ambiguous``  geometry cannot choose between GT lines
    * ``unassigned`` no link, no declaration and no proposal (e.g. a list of links that leaves a
                     geometry-certain box out); it is never scored as an extra box silently
    """
    from app.services import alignment_v2
    from app.services.correspondence_scoring import SCORING_REVISION, grouped_compact
    references, links, proposed = v2_links(refs, boxes, data)
    decided = {b for link in links for b in link["box_ids"]} | set(data.extra_box_ids)
    pending = [p for p in proposed["proposals"] if not set(p["box_ids"]) & decided]
    units = alignment_v2.evaluation_units(links, references, boxes)
    unresolved = [b for b in proposed["unresolved"] if b not in decided]
    ambiguous = [b for b in proposed["ambiguous"] if b not in decided]
    proposed_for = {b for p in pending for b in p["box_ids"]}
    unassigned = [b["id"] for b in boxes if b["id"] not in decided and b["id"] not in proposed_for
                  and b["id"] not in ambiguous and b["id"] not in proposed["extra"]]
    complete = not pending and not unresolved and not unassigned
    scored = data.confirmed_gt and complete
    rows = [dict(**unit, ground_truth=reference, prediction=prediction,
                 metrics=compact_comparison(prediction, reference) if scored else None)
            for prediction, reference, unit in units]
    document_metrics = sequence_metrics = None
    if scored:
        document_metrics = grouped_compact([(prediction, reference) for prediction, reference, _ in units])
        document_metrics.pop("groups")
        sequence_metrics = compact_comparison(run.final_text or "", "\n".join(r.text for r in refs))
    return dict(run_id=str(run.id), contract_version=alignment_v2.CONTRACT_VERSION, contract_revision=SCORING_REVISION,
                geometry_available=proposed["geometry_available"], boxes=boxes, links=links,
                prediction_units=source, detector_boxes_incomplete=source == "ocr_lines" and detector_boxes > 0,
                proposals=proposed["proposals"], pending=pending, unresolved=unresolved,
                ambiguous=ambiguous, unassigned=unassigned, rows=rows,
                declared_extra=list(data.extra_box_ids),
                basis_counts=alignment_v2.basis_counts(links), complete=complete,
                missing=sum(u["kind"] == "missing" for _, _, u in units),
                extra=sum(u["kind"] == "extra" for _, _, u in units),
                # Official v2 score: sum over the units. The text-sequence comparison (stored OCR
                # order against the document GT, no correspondence) is a separate, named metric.
                document_metrics=document_metrics, sequence_metrics=sequence_metrics,
                gt_confirmed=data.confirmed_gt, overlap_threshold=alignment_v2.OVERLAP_THRESHOLD)
