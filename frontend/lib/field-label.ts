/**
 * V-07 adaptive Field labels. A badge is drawn at a fixed screen size (FieldLabel scales by
 * 1/zoom), so whether its text fits depends on the box's width on screen. When the full text
 * ("Field 07 · ไม่มี GT") is wider than the box, the compact form is used: the number plus
 * symbols that carry the status without colour ("07 ⚠", "07 ✕"). The selected Field always
 * shows the full text, and the viewer's legend explains the symbols.
 */
export const LABEL_FONT = "bold 10px Tahoma, sans-serif";
const PADDING = 12; // FieldLabel Text padding 6 on each side

export const STATUS_SYMBOL = { missing: "⚠", error: "✕" } as const;

let context: CanvasRenderingContext2D | null | undefined;
function measure(text: string): number {
  if (context === undefined) {
    context = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
    if (context) context.font = LABEL_FONT;
  }
  // Without a canvas (server render, tests in Node) use a generous per-character estimate.
  return context ? context.measureText(text).width : Array.from(text).length * 7;
}

export function labelWidth(text: string, measureText: (text: string) => number = measure): number {
  return measureText(text) + PADDING;
}

export type LabelParts = { name: string; index: number | null; missing: boolean; error: boolean };

export function fullLabel({ name, missing, error }: LabelParts): string {
  return `${name}${missing ? " · ไม่มี GT" : ""}${error ? " · OCR error" : ""}`;
}

export function compactLabel({ name, index, missing, error }: LabelParts): string {
  const id = index == null ? name : String(index).padStart(2, "0");
  return `${id}${missing ? ` ${STATUS_SYMBOL.missing}` : ""}${error ? ` ${STATUS_SYMBOL.error}` : ""}`;
}

/** Full text when it fits in the box's on-screen width, otherwise the compact form. */
export function fitLabel(parts: LabelParts, boxScreenWidth: number, measureText?: (text: string) => number): string {
  const full = fullLabel(parts);
  return labelWidth(full, measureText) <= boxScreenWidth ? full : compactLabel(parts);
}

/** Badge height on screen: 10 px text + 6 px padding above and below. */
export const LABEL_HEIGHT = 22;
/** FieldLabel draws "above" this far over the box top (screen px), clamped to the page top. */
export const LABEL_OFFSET = 24;

export type LabelBox = { id: string; x1: number; y1: number; x2: number; parts: LabelParts };
export type Placement = { text: string; inside: boolean };

const GAP = 2; // screen px kept clear between badges (the whole badge counts, not only its text)

/**
 * Choose text and position for every label so no badge covers another: above the box
 * (the usual place), else inside its top edge, each first with the text that fits the box and
 * then with the compact text. Coordinates are page coordinates; `scale` is the zoom.
 * A box whose label cannot be placed without covering another (boxes stacked closer than a
 * badge, e.g. a whole page on a phone) gets no entry: its outline stays drawn and selectable,
 * the selected Field still shows its full label, and the viewer reports how many labels are
 * hidden until the user zooms in. Covering labels would make several numbers unreadable instead.
 */
type ScreenRect = { x: number; y: number; w: number; h: number };
const touches = (a: ScreenRect, b: ScreenRect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** The screen rectangle a badge takes (with the gap kept clear around it). */
export function labelRect(box: { x1: number; y1: number }, placement: Placement, scale: number, measureText?: (text: string) => number): ScreenRect {
  return {
    x: box.x1 * scale, y: placement.inside ? box.y1 * scale : Math.max(0, box.y1 * scale - LABEL_OFFSET),
    w: labelWidth(placement.text, measureText) + GAP, h: LABEL_HEIGHT + GAP,
  };
}

/** Radius on screen of the triangle that marks a Field without Ground Truth whose label is not drawn. */
export const MARKER_RADIUS = 6;

/**
 * Centre (screen px) of that triangle: above the box's top-left corner, the usual place, unless a
 * drawn label of another Field is there; then the first inner corner of its own box that is free.
 * Where boxes are packed closer than a badge no place is free: the one that a label covers least
 * is taken (the viewer draws labels over the marks, so a mark never hides a Field's number).
 */
export function markerPosition(box: { x1: number; y1: number; x2: number; y2: number }, labels: ScreenRect[], scale: number): { x: number; y: number } {
  const left = box.x1 * scale + 8, right = box.x2 * scale - 8, top = box.y1 * scale + 8, bottom = box.y2 * scale - 8;
  const places = [{ x: left, y: Math.max(7, box.y1 * scale - 9) }, { x: left, y: top }, { x: right, y: top }, { x: left, y: bottom }, { x: right, y: bottom }];
  const covered = (p: { x: number; y: number }) => Math.max(0, ...labels.map((label) =>
    Math.max(0, Math.min(p.x + MARKER_RADIUS, label.x + label.w) - Math.max(p.x - MARKER_RADIUS, label.x))
    * Math.max(0, Math.min(p.y + MARKER_RADIUS, label.y + label.h) - Math.max(p.y - MARKER_RADIUS, label.y))));
  let best = places[0], least = covered(best);
  for (const place of places.slice(1)) {
    const area = covered(place);
    if (area < least) { best = place; least = area; }
  }
  return best;
}

export function layoutLabels(boxes: LabelBox[], scale: number, measureText?: (text: string) => number): Map<string, Placement> {
  const placed: ScreenRect[] = [];
  const result = new Map<string, Placement>();
  const collides = (r: ScreenRect) => placed.some((p) => touches(r, p));
  const ordered = [...boxes].sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
  for (const box of ordered) {
    const fitted = fitLabel(box.parts, (box.x2 - box.x1) * scale, measureText), compact = compactLabel(box.parts);
    const texts = fitted === compact ? [compact] : [fitted, compact];
    const rect = (text: string, inside: boolean) => labelRect(box, { text, inside }, scale, measureText);
    let chosen: Placement | null = null;
    for (const text of texts) {
      for (const inside of [false, true]) if (!chosen && !collides(rect(text, inside))) chosen = { text, inside };
    }
    if (!chosen) continue;
    placed.push(rect(chosen.text, chosen.inside));
    result.set(box.id, chosen);
  }
  return result;
}
