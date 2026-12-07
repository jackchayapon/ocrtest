"""Evaluation Contract v2 correspondence for full-image OCR (OCRLab_Evaluation_Contract_V2.md).

v2 changes WHICH detected regions are compared with WHICH Ground Truth lines, never how a pair
is scored: CER/WER and normalization are the v1 functions. The document score is the sum over the
confirmed units (``correspondence_scoring``, scoring revision 2), not one comparison of joined text.

A correspondence is a list of *links*. A link joins one or more detected boxes to one or more
consecutive GT references and is scored as one unit:

* one box  -> one reference   (``one_to_one``)
* n boxes  -> one reference   (``split``, C2-1: boxes read in geometric reading order)
* one box  -> n consecutive references (``merge``, C2-2: the references are joined, the box text is
  never divided between them)
* n boxes  -> n consecutive references (``merge_split``)

Every link records its basis. Only ``geometry`` (each box overlaps exactly one reference by the v1
rule) is applied without a person. ``proposal_geometry`` (C2-2/C2-3/C2-4) and ``proposal_order``
(C2-5) are suggestions that must be confirmed; ``manual`` is a person's own choice. Recognized
text never chooses a proposal: it is reported next to a proposal as evidence for the reviewer.
"""
from __future__ import annotations

import math
from collections import Counter

from app.core.errors import AppError
from app.services.global_order import ordered_detection_boxes
from app.services.metrics_service import levenshtein, normalize_text

CONTRACT_VERSION = 2
OVERLAP_THRESHOLD = 0.5  # same rule as v1: intersection / smaller area
MERGE_COVERAGE = 0.8  # a merge needs the box to cover most of every merged reference
DISPLACED_REACH = 1.5  # displaced proposal: centre distance within 1.5 x the taller height
BASES = ("geometry", "proposal_geometry", "proposal_order", "manual")


def _area(b):
    return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])


def _intersection(a, b):
    return max(0.0, min(a[2], b[2]) - max(a[0], b[0])) * max(0.0, min(a[3], b[3]) - max(a[1], b[1]))


def overlap_small(a, b):
    small = min(_area(a), _area(b))
    return _intersection(a, b) / small if small > 0 else 0.0


def coverage(of, by):
    """Share of ``of`` covered by ``by``."""
    area = _area(of)
    return _intersection(of, by) / area if area > 0 else 0.0


def _centre_distance(a, b):
    return math.hypot((a[0] + a[2] - b[0] - b[2]) / 2, (a[1] + a[3] - b[1] - b[3]) / 2)


def _roi(ref):
    roi = ref.get("roi")
    return [roi["x1"], roi["y1"], roi["x2"], roi["y2"]] if roi else None


def text_similarity(a, b):
    """Shown to the reviewer only. 1 = identical after v1 normalization."""
    a, b = normalize_text(a or ""), normalize_text(b or "")
    if not a and not b:
        return 1.0
    return round(1 - levenshtein(a, b) / max(len(a), len(b)), 4)


def propose(references, boxes):
    """Correspondence proposals from geometry only.

    ``references``: [{id, text, roi|None}] in GT order. ``boxes``: [{id, bbox, text, order}] in stored
    order. Returns {links, proposals, unresolved, extra, geometry_available}. ``links`` are the
    geometry-certain links (applied without a person); ``proposals`` need confirmation.
    """
    rois = {r["id"]: _roi(r) for r in references}
    rank = {r["id"]: i for i, r in enumerate(references)}
    geometry_available = bool(boxes) and all(rois.values()) and all(b.get("bbox") for b in boxes)
    if not geometry_available:
        return dict(links=[], proposals=order_proposals(references, boxes), unresolved=[b["id"] for b in boxes],
                    ambiguous=[], extra=[], geometry_available=False)
    certain, ambiguous, displaced = {}, [], []
    for box in boxes:
        candidates = sorted(((overlap_small(box["bbox"], rois[r["id"]]), r["id"]) for r in references),
                            key=lambda c: (-c[0], rank[c[1]]))
        strong = [c for c in candidates if c[0] >= OVERLAP_THRESHOLD]
        if len(strong) == 1:
            certain.setdefault(strong[0][1], []).append(box)
        elif strong:
            ambiguous.append((box, [rid for _, rid in strong]))
        else:
            displaced.append(box)
    links = [_link(sorted(group, key=lambda b: b["order"]), [rid], "geometry") for rid, group in certain.items()]
    links.sort(key=lambda link: rank[link["reference_ids"][0]])
    taken = set(certain)
    proposals, unresolved, extra = [], [], []
    for box, candidate_ids in ambiguous:
        ordered = sorted(candidate_ids, key=rank.get)
        consecutive = all(rank[b] - rank[a] == 1 for a, b in zip(ordered, ordered[1:]))
        covered = all(coverage(rois[rid], box["bbox"]) >= MERGE_COVERAGE for rid in ordered)
        if consecutive and covered:
            proposals.append(_proposal(box, ordered, "merge", references))  # C2-2
            continue
        # C2-3: the reference with the largest overlap; a tie is broken by centre distance only.
        scored = sorted(((-overlap_small(box["bbox"], rois[rid]), _centre_distance(box["bbox"], rois[rid]), rank[rid], rid)
                         for rid in candidate_ids))
        best, second = scored[0], scored[1]
        if math.isclose(best[0], second[0]) and math.isclose(best[1], second[1]):
            unresolved.append(box["id"])  # nothing in the geometry separates them: a person decides
        else:
            proposals.append(_proposal(box, [best[3]], "overlap", references))
    for box in displaced:  # C2-4: nearest reference by position, free references first
        reach = DISPLACED_REACH * max(box["bbox"][3] - box["bbox"][1], 1)
        near = []
        for ref in references:
            roi = rois[ref["id"]]
            distance = _centre_distance(box["bbox"], roi)
            if distance <= max(reach, DISPLACED_REACH * (roi[3] - roi[1])) or _intersection(box["bbox"], roi) > 0:
                near.append((ref["id"] in taken, -overlap_small(box["bbox"], roi), distance, rank[ref["id"]], ref["id"]))
        if near:
            proposals.append(_proposal(box, [min(near)[4]], "displaced", references))
        else:
            extra.append(box["id"])
    # In geometry mode every unresolved box is ambiguous: it overlaps several GT lines equally.
    return dict(links=links, proposals=proposals, unresolved=unresolved, ambiguous=list(unresolved), extra=extra,
                geometry_available=True)


def order_proposals(references, boxes):
    """C2-5: no reliable geometry. Pair stored OCR lines with GT lines by position in order only.

    Monotonic and text-blind: the k-th OCR line is proposed for the k-th GT line; surplus lines on
    either side stay missing/extra. Every pair must be confirmed or changed by a person.
    """
    return [dict(box_ids=[box["id"]], reference_ids=[references[i]["id"]], kind="one_to_one", reason="reading_order",
                 basis="proposal_order", evidence=dict(text_similarity=text_similarity(box["text"], references[i]["text"])))
            for i, box in enumerate(boxes) if i < len(references)]


def _proposal(box, reference_ids, reason, references):
    texts = {r["id"]: r["text"] for r in references}
    return dict(box_ids=[box["id"]], reference_ids=reference_ids, reason=reason, basis="proposal_geometry",
                kind="merge" if len(reference_ids) > 1 else "one_to_one",
                evidence=dict(text_similarity=text_similarity(box["text"], " ".join(texts[r] for r in reference_ids))))


def _link(boxes, reference_ids, basis):
    kind = ("merge_split" if len(boxes) > 1 and len(reference_ids) > 1 else "merge" if len(reference_ids) > 1
            else "split" if len(boxes) > 1 else "one_to_one")
    return dict(box_ids=[b["id"] for b in boxes], reference_ids=list(reference_ids), kind=kind, basis=basis)


def validate_links(links, references, boxes):
    """Reject links that would double-count text or merge non-adjacent GT lines."""
    rank = {r["id"]: i for i, r in enumerate(references)}
    box_ids = {b["id"] for b in boxes}
    seen_boxes, seen_refs = Counter(), Counter()
    for link in links:
        if not link["box_ids"] or not link["reference_ids"]:
            raise AppError("A link needs at least one detected box and one GT line", 422)
        if link.get("basis") not in BASES:
            raise AppError("Unknown correspondence basis", 422)
        if any(b not in box_ids for b in link["box_ids"]) or any(r not in rank for r in link["reference_ids"]):
            raise AppError("Unknown box or reference in link", 422)
        ordered = sorted(link["reference_ids"], key=rank.get)
        if any(rank[b] - rank[a] != 1 for a, b in zip(ordered, ordered[1:])):
            raise AppError("A merged group must contain consecutive GT lines", 422)
        seen_boxes.update(link["box_ids"])
        seen_refs.update(link["reference_ids"])
    if any(count > 1 for count in seen_boxes.values()):
        raise AppError("A detected box can belong to only one link", 422)
    if any(count > 1 for count in seen_refs.values()):
        raise AppError("A GT line can belong to only one link", 422)


def classify_basis(link, proposal_result):
    """Record whether a confirmed link came from geometry, a confirmed proposal, or a person."""
    key = (frozenset(link["box_ids"]), frozenset(link["reference_ids"]))
    if any(key == (frozenset(g["box_ids"]), frozenset(g["reference_ids"])) for g in proposal_result["links"]):
        return "geometry"
    for proposal in proposal_result["proposals"]:
        if key == (frozenset(proposal["box_ids"]), frozenset(proposal["reference_ids"])):
            return proposal["basis"]
    return "manual"


def evaluation_units(links, references, boxes):
    """Scoring units in GT order: one per link, one per unlinked GT line (missing), one per
    unlinked box (extra, appended in stored order). Returns [(prediction, reference, unit)]."""
    validate_links(links, references, boxes)
    by_id = {b["id"]: b for b in boxes}
    rank = {r["id"]: i for i, r in enumerate(references)}
    texts = {r["id"]: r["text"] for r in references}
    starts = {}
    for link in links:
        starts[min(rank[r] for r in link["reference_ids"])] = link
    units, covered = [], set()
    for index, ref in enumerate(references):
        if ref["id"] in covered:
            continue
        link = starts.get(index)
        if link is None:
            units.append(("", ref["text"], dict(kind="missing", reference_ids=[ref["id"]], box_ids=[], basis=None)))
            continue
        refs = sorted(link["reference_ids"], key=rank.get)
        covered.update(refs)
        group = ordered_detection_boxes([by_id[b] for b in link["box_ids"]])  # C2-1 geometric reading order
        prediction = " ".join(" ".join((b["text"] or "").splitlines()) for b in group)
        units.append((prediction, " ".join(texts[r] for r in refs),
                      dict(kind=link["kind"], reference_ids=refs, box_ids=[b["id"] for b in group], basis=link["basis"])))
    linked = {b for link in links for b in link["box_ids"]}
    for box in sorted((b for b in boxes if b["id"] not in linked), key=lambda b: b["order"]):
        units.append((" ".join((box["text"] or "").splitlines()), "",
                      dict(kind="extra", reference_ids=[], box_ids=[box["id"]], basis=None)))
    return units


def basis_counts(links):
    return dict(Counter(link["basis"] for link in links))
