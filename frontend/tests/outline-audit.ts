import sharp from "sharp";
import { expect, type Locator } from "@playwright/test";

// Geometry audit for the Field outlines drawn on the review canvas.
//
// The outlines come from a cached Konva layer (components/ReviewFieldLayers.tsx). Its bitmap
// origin follows the layer bounds, and the name badges are part of those bounds, so showing or
// hiding the names re-rasterises every outline at another sub-pixel phase. The geometry is the
// same; the anti-aliased bytes are not. Comparing bytes therefore says nothing about geometry,
// and comparing one small patch would miss an outline that disappeared somewhere else.
//
// This audit measures, for every Field and every visible edge, where the stroke actually is
// and how much of it is there, and compares that with the position computed from the saved
// ROI and the viewer transform. A second check compares two frames everywhere except the name
// badges and the expected outline zones, which is what catches a box that should not exist.

export type Box = { x1: number; y1: number; x2: number; y2: number };
export type View = { scale: number; x: number; y: number };
export type Frame = { data: Buffer; width: number; height: number; channels: number; view: View };
export type Finding = { field: number; edge: string; problem: string; detail: string };
export type Raster = { data: Buffer; width: number; height: number; channels: number };
/** `checked[i]` = edges of Field i that were actually measured. */
export type Audit = { findings: Finding[]; numeric: number; presenceOnly: number; skipped: number; checked: number[] };

const STROKE_RGB = [220, 38, 38]; // #dc2626, outline of a Field without Ground Truth
// How much redder than its other channels a colour is. Linear along any mix with the stroke
// colour, zero for black, grey and white, negative for blue and purple: dark or bluish page
// content next to a stroke does not read as stroke.
const redness = (rgb: number[]) => rgb[0] - Math.max(rgb[1], rgb[2]);
const chroma = (rgb: number[]) => Math.max(...rgb) - Math.min(...rgb);
/** Page content at least this saturated under a probe makes colour useless there. */
const COLOURED_PAGE = 60;

export async function loadRaster(file: string): Promise<Raster> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}
const HALF = 5; // probe reaches 5 px to each side of the expected stroke
const LINES = 4; // and 4 px to each side along it (9 lines)
/** Largest centre error accepted. Real frames measure <= 0.35 px (anti-aliasing + cache phase). */
export const CENTRE_TOLERANCE = 0.5;
/** Accepted measured / expected stroke coverage. One of two adjacent strokes missing gives 0.5. */
export const COVERAGE_RANGE: [number, number] = [0.7, 1.4];
// REQ-02: the outline is 1.25 px on screen at every zoom (cached or drawn live). Until then the
// cached layer drew it 1.25 * view scale wide: about 0.5 px at fit and several px zoomed in.
const strokeWidth = (view: View) => (view.scale > 0 ? 1.25 : 0);

export async function captureFrame(viewer: Locator): Promise<Frame> {
  const canvas = viewer.locator(".konvajs-content");
  const readView = () => viewer.evaluate((el) => JSON.stringify([
    el.getAttribute("data-view-scale"), el.getAttribute("data-view-x"), el.getAttribute("data-view-y"),
  ]));
  let png: Buffer = Buffer.alloc(0), captured = "", origin = { x: 0, y: 0 };
  // Use a screenshot only when the transform did not change while it was taken.
  await expect.poll(async () => {
    const before = await readView(), box = await canvas.boundingBox(), shot = await canvas.screenshot({ scale: "css", animations: "disabled" });
    if (!box || before !== await readView()) return false;
    png = shot; captured = before; origin = box; return true;
  }).toBe(true);
  const [scale, x, y] = (JSON.parse(captured) as string[]).map(Number);
  // The page can place the canvas at a fractional CSS position (it depends on the height of the
  // text above it). Chromium composites the canvas at the nearest whole pixel, while the element
  // screenshot is clipped from the whole pixel below the box, so when the fraction is >= 0.5 the
  // canvas content sits 1 px further into the image. Measured: top 371.28 -> no shift,
  // 328.89 -> every outline +0.99 px. Expected positions are moved by that same whole pixel.
  const shift = (value: number) => Math.round(value) - Math.floor(value);
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels,
    view: { scale, x: x + shift(origin.x), y: y + shift(origin.y) } };
}

/** A stored canvas frame (same format as captureFrame) with the transform it was taken at. */
export async function frameFromFile(file: string, view: View): Promise<Frame> {
  return { ...(await loadRaster(file)), view };
}

const onScreen = (view: View, box: Box) => ({
  x1: view.x + box.x1 * view.scale, y1: view.y + box.y1 * view.scale,
  x2: view.x + box.x2 * view.scale, y2: view.y + box.y2 * view.scale,
});
// A name badge sits 24 px above its Field (clamped to the page top) and casts a soft shadow.
const badgeTop = (view: View, box: Box) => view.y + Math.max(0, box.y1 - 24 / view.scale) * view.scale;

function pixel(frame: Frame, x: number, y: number) {
  const i = (y * frame.width + x) * frame.channels;
  return [frame.data[i], frame.data[i + 1], frame.data[i + 2]];
}
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

type Probe = { field: number; edge: "left" | "right" | "top" | "bottom"; vertical: boolean; at: number; along: number };

/** Stroke coverage (px) and centre measured across one probe, as medians over its lines. */
function measure(frame: Frame, probe: Probe, expectedCentre: number, byColour: boolean) {
  const centre = Math.floor(probe.at), along = Math.round(probe.along);
  const totals: number[] = [], centres: number[] = [];
  for (let line = along - LINES; line <= along + LINES; line++) {
    const row: number[][] = [];
    for (let across = centre - HALF; across <= centre + HALF; across++) {
      const x = probe.vertical ? across : line, y = probe.vertical ? line : across;
      if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) return null;
      row.push(pixel(frame, x, y));
    }
    // The page ends next to the outermost outlines, so each side has its own background.
    const side = (from: number) => [0, 1, 2].map((c) => (row[from][c] + row[from + 1][c]) / 2);
    const before = side(0), after = side(row.length - 2);
    let total = 0, moment = 0;
    row.forEach((rgb, index) => {
      const position = centre - HALF + index + 0.5, background = position < expectedCentre ? before : after;
      let coverage: number;
      if (byColour) {
        // Share of the way from the local background to the stroke colour.
        coverage = (redness(rgb) - redness(background)) / (redness(STROKE_RGB) - redness(background));
      } else {
        // Any saturated stroke (blue with Ground Truth, purple when selected).
        coverage = (chroma(rgb) - chroma(background)) / 180;
      }
      coverage = Math.min(1, Math.max(0, coverage - 0.03));
      total += coverage; moment += coverage * position;
    });
    totals.push(total);
    if (total > 1e-6) centres.push(moment / total);
  }
  return { coverage: median(totals), centre: centres.length ? median(centres) : NaN };
}

/**
 * Compare the rendered outlines with `boxes` (document pixels, in Field order).
 * `plain[i] === false` marks a Field whose outline is not the plain red one (it has Ground
 * Truth, or it is the selected Field): its strokes are only checked for presence.
 */
export function auditOutlines(frame: Frame, boxes: Box[], options: { labelsVisible: boolean; plain?: boolean[]; page?: Raster; stroke?: number }): Audit {
  // `stroke` overrides the expected on-screen width, for stored frames from an older renderer.
  const { view } = frame, stroke = options.stroke ?? strokeWidth(view), findings: Finding[] = [];
  const checked = boxes.map(() => 0);
  let numeric = 0, presenceOnly = 0, skipped = 0;
  // True when the page itself is strongly coloured where the stroke should be (the purple bar
  // across the top of the sample page): a coloured stroke cannot be told from the page there.
  const colouredPage = (probe: Probe) => {
    const page = options.page;
    if (!page) return false;
    const toPage = (screenX: number, screenY: number) => [Math.round((screenX - view.x) / view.scale), Math.round((screenY - view.y) / view.scale)];
    const [ax, ay] = probe.vertical ? toPage(probe.at - 3, probe.along - LINES) : toPage(probe.along - LINES, probe.at - 3);
    const [bx, by] = probe.vertical ? toPage(probe.at + 3, probe.along + LINES) : toPage(probe.along + LINES, probe.at + 3);
    for (let y = Math.max(0, ay); y <= Math.min(page.height - 1, by); y++)
      for (let x = Math.max(0, ax); x <= Math.min(page.width - 1, bx); x++) {
        const i = (y * page.width + x) * page.channels;
        if (chroma([page.data[i], page.data[i + 1], page.data[i + 2]]) >= COLOURED_PAGE) return true;
      }
    return false;
  };
  const screen = boxes.map((box) => onScreen(view, box));
  screen.forEach((s, field) => {
    const probes: Probe[] = [];
    const clamped = boxes[field].y1 - 24 / view.scale < 0; // its own badge covers the top of the box
    const along = s.y1 + 17; // between this Field's badge shadow and the badge of the row below
    if (options.labelsVisible && (clamped || s.y2 - s.y1 < 40)) skipped += 2;
    else {
      probes.push({ field, edge: "left", vertical: true, at: s.x1, along: options.labelsVisible ? along : s.y1 + (s.y2 - s.y1) * 0.33 });
      probes.push({ field, edge: "right", vertical: true, at: s.x2, along: options.labelsVisible ? along : s.y1 + (s.y2 - s.y1) * 0.33 });
    }
    // With names shown the badges cover the top and bottom edges, so those are checked hidden.
    if (!options.labelsVisible) {
      probes.push({ field, edge: "top", vertical: false, at: s.y1, along: (s.x1 + s.x2) / 2 });
      probes.push({ field, edge: "bottom", vertical: false, at: s.y2, along: (s.x1 + s.x2) / 2 });
    }
    for (const probe of probes) {
      if (colouredPage(probe)) { skipped++; continue; }
      // Every expected stroke that crosses this probe (a neighbour's edge is 1.6 px away).
      let expected = 0, moment = 0, allPlain = true;
      screen.forEach((other, index) => {
        const edges = probe.vertical ? [[other.x1, other.y1, other.y2], [other.x2, other.y1, other.y2]]
          : [[other.y1, other.x1, other.x2], [other.y2, other.x1, other.x2]];
        for (const [position, from, to] of edges) {
          if (Math.abs(position - probe.at) <= HALF - 1.5 && from + 2 <= probe.along && probe.along <= to - 2) {
            expected += stroke; moment += stroke * position;
            if (options.plain && options.plain[index] === false) allPlain = false;
          }
        }
      });
      const expectedCentre = moment / expected;
      const got = measure(frame, probe, expectedCentre, allPlain);
      const report = (problem: string, detail: string) => findings.push({ field: field + 1, edge: probe.edge, problem, detail });
      if (!got) { report("outside the canvas", `expected at ${expectedCentre.toFixed(2)}`); continue; }
      const ratio = got.coverage / expected;
      const detail = `coverage ${got.coverage.toFixed(2)} px of ${expected.toFixed(2)} expected, centre ${Number.isNaN(got.centre) ? "none" : got.centre.toFixed(2)} vs ${expectedCentre.toFixed(2)}`;
      checked[field]++;
      if (!allPlain) {
        presenceOnly++;
        if (ratio < 0.5) report("outline missing", detail);
        continue;
      }
      numeric++;
      if (ratio < COVERAGE_RANGE[0]) report(ratio < 0.2 ? "outline missing" : "outline partly missing", detail);
      else if (ratio > COVERAGE_RANGE[1]) report("unexpected extra outline", detail);
      else if (Math.abs(got.centre - expectedCentre) > CENTRE_TOLERANCE) report("outline in the wrong place", detail);
    }
  });
  return { findings, numeric, presenceOnly, skipped, checked };
}

/**
 * Pixels that differ between two frames of the same view, ignoring the name badges (when
 * `labels` says a frame shows them) and a 3 px zone around every expected outline, where the
 * two frames may legitimately differ in anti-aliasing. Anything left is new or lost content.
 */
export function differencesOutside(reference: Frame, tested: Frame, boxes: Box[], options: { labels: boolean }) {
  expect([tested.width, tested.height, tested.view]).toEqual([reference.width, reference.height, reference.view]);
  const { width, height, view } = reference, masked = new Uint8Array(width * height);
  const mask = (x1: number, y1: number, x2: number, y2: number) => {
    for (let y = Math.max(0, Math.floor(y1)); y <= Math.min(height - 1, Math.ceil(y2)); y++)
      for (let x = Math.max(0, Math.floor(x1)); x <= Math.min(width - 1, Math.ceil(x2)); x++) masked[y * width + x] = 1;
  };
  for (const box of boxes) {
    const s = onScreen(view, box);
    mask(s.x1 - 3, s.y1 - 3, s.x1 + 3, s.y2 + 3); mask(s.x2 - 3, s.y1 - 3, s.x2 + 3, s.y2 + 3);
    mask(s.x1 - 3, s.y1 - 3, s.x2 + 3, s.y1 + 3); mask(s.x1 - 3, s.y2 - 3, s.x2 + 3, s.y2 + 3);
    if (options.labels) { const top = badgeTop(view, box); mask(s.x1 - 8, top - 8, s.x1 + 150, top + 34); }
  }
  let different = 0, compared = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (masked[y * width + x]) continue;
    compared++;
    const a = pixel(reference, x, y), b = pixel(tested, x, y);
    if (Math.abs(a[0] - b[0]) > 2 || Math.abs(a[1] - b[1]) > 2 || Math.abs(a[2] - b[2]) > 2) different++;
  }
  return { different, compared };
}

export const describeFindings = (audit: Audit) =>
  audit.findings.map((f) => `Field ${f.field} ${f.edge}: ${f.problem} (${f.detail})`).join("\n");
