import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { auditOutlines, captureFrame, describeFindings, differencesOutside, frameFromFile, loadRaster, type Box, type Frame } from "./outline-audit";

// Controls for tests/outline-audit.ts, on real frames from the real application.
// The positive control shows the audit accepts a correct render in both name states. Each
// negative control introduces one defect class and must be reported; if the audit ever goes
// blind to one of them, this file fails instead of workflow-audit.spec.ts passing silently.
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";
const WIDTH = 1000, HEIGHT = 1320; // public/sample-document.png

const cell = (index: number): Box => ({
  x1: Math.floor((index % 8) * WIDTH / 8 + 2), y1: Math.floor(Math.floor(index / 8) * HEIGHT / 10 + 2),
  x2: Math.floor(((index % 8) + 1) * WIDTH / 8 - 2), y2: Math.floor((Math.floor(index / 8) + 1) * HEIGHT / 10 - 2),
});
const EMPTY = [36, 43]; // two cells left free so that a box can be added
const baseCells = Array.from({ length: 80 }, (_, index) => index).filter((index) => !EMPTY.includes(index));
const base = baseCells.map(cell);
const at = (cellIndex: number) => baseCells.indexOf(cellIndex); // position of a cell in `base`
// The first Field is the selected one after loading: purple overlay instead of the plain outline.
const plainFor = (boxes: Box[]) => boxes.map((_, index) => index !== 0);

async function render(page: Page, request: APIRequestContext, boxes: Box[], withGroundTruth: number[] = [0]) {
  const config = await (await request.post(`${api}/api/pipelines`, { data: {
    name: `Outline ${randomUUID()}`, source: "custom", execution_mode: "integrated", version: "6", det_weight: "baseline", rec_weight: "baseline",
  } })).json();
  try {
    const doc = await (await request.post(`${api}/api/documents`, { multipart: { file: {
      name: "outline.png", mimeType: "image/png", buffer: readFileSync("public/sample-document.png"),
    } } })).json();
    expect([doc.width, doc.height]).toEqual([WIDTH, HEIGHT]);
    const created = await (await request.post(`${api}/api/test-cases`, { data: {
      document_id: doc.id, workflow: "global", ground_truth_raw: "synthetic disables prefill",
    } })).json();
    // One Field with Ground Truth keeps the automatic draft prefill off, so every other Field
    // stays "missing Ground Truth" and is drawn with the plain red outline the audit measures.
    // With names hidden such a Field also gets a small triangle above its top-left corner.
    const fields = boxes.map((roi, index) => ({ id: randomUUID(), field_index: index + 1, source: "manual", ground_truth_raw: withGroundTruth.includes(index) ? "draft" : null, roi }));
    const saved = await request.put(`${api}/api/test-cases/${created.id}/global-fields`, { data: { fields, confirmed: true } });
    expect(saved.status(), await saved.text()).toBe(200);
    const job = await (await request.post(`${api}/api/test-cases/${created.id}/jobs`, { data: { pipelines: [config.pipeline_id], idempotency_key: randomUUID() } })).json();
    await expect.poll(async () => (await (await request.get(`${api}/api/ocr-jobs/${job.job_id}`)).json()).status, { timeout: 45000 }).toBe("completed");
    await page.goto(`/workflow/${created.id}/ground-truth?edit=1`);
    const viewer = page.getByTestId("document-viewer");
    await expect(viewer).toHaveAttribute("aria-busy", "false");
    await page.getByRole("button", { name: "Sub-fields", exact: true }).click();
    await viewer.locator(".konvajs-content").scrollIntoViewIfNeeded();
    await expect(viewer).toHaveAttribute("data-active-field", fields[0].id);
    await expect(viewer).toHaveAttribute("data-show-field-labels", "true");
    const labelled = await captureFrame(viewer);
    await viewer.getByRole("button", { name: "แสดงชื่อ Field", exact: true }).click();
    await expect(viewer).toHaveAttribute("data-show-field-labels", "false");
    // The cached layer is rebuilt after the attribute changes; wait for the badges to go.
    let hidden: Frame = labelled;
    await expect.poll(async () => {
      hidden = await captureFrame(viewer);
      return differencesOutside(hidden, labelled, [], { labels: false }).different;
    }).toBeGreaterThan(0);
    return { labelled, hidden };
  } finally {
    await request.delete(`${api}/api/pipelines/${config.pipeline_id}`);
  }
}

test("outline audit: accepts a correct render and reports every defect class", async ({ page, request }) => {
  test.setTimeout(120000);
  const good = await render(page, request, base);
  const plain = plainFor(base), samplePage = await loadRaster("public/sample-document.png");

  // Positive control: both name states, every Field, and nothing new outside badges/outlines.
  const shown = auditOutlines(good.labelled, base, { labelsVisible: true, plain, page: samplePage });
  const hidden = auditOutlines(good.hidden, base, { labelsVisible: false, plain, page: samplePage });
  expect(describeFindings(shown)).toBe("");
  expect(describeFindings(hidden)).toBe("");
  // The audit really measured: all four edges of every Field with names hidden.
  expect(hidden.numeric + hidden.presenceOnly + hidden.skipped).toBe(base.length * 4);
  expect(hidden.skipped).toBeLessThanOrEqual(base.length * 4 * 0.06); // coloured page content only
  expect(hidden.numeric).toBeGreaterThan(base.length * 4 * 0.9);
  expect(Math.min(...hidden.checked)).toBeGreaterThanOrEqual(3); // no Field goes unverified
  // Names shown: left/right of every Field except the top row, whose badges cover the probes.
  expect(shown.numeric + shown.presenceOnly + shown.skipped).toBe(base.length * 2);
  expect(shown.skipped).toBeLessThanOrEqual(16 + 4);
  expect(differencesOutside(good.labelled, good.hidden, base, { labels: true }).different).toBe(0);
  test.info().annotations.push({ type: "positive control", description: `hidden: ${hidden.numeric} numeric + ${hidden.presenceOnly} presence probes, ${hidden.skipped} skipped; shown: ${shown.numeric} + ${shown.presenceOnly}, ${shown.skipped} skipped` });
  console.log(`[outline-audit] hidden numeric=${hidden.numeric} presence=${hidden.presenceOnly} skipped=${hidden.skipped}; shown numeric=${shown.numeric} presence=${shown.presenceOnly} skipped=${shown.skipped}`);

  const problems = (boxes: Box[], frame = good.hidden, labelsVisible = false) =>
    auditOutlines(frame, boxes, { labelsVisible, plain: plainFor(boxes), page: samplePage }).findings;
  const named = (list: ReturnType<typeof problems>, field: number) => list.filter((f) => f.field === field).map((f) => `${f.edge}: ${f.problem}`);

  // 1. Missing bounding box: a Field that should be drawn in a free cell is not there.
  const withPhantom = [...base, cell(EMPTY[0])];
  const missing = problems(withPhantom);
  const phantom = missing.filter((f) => f.field === withPhantom.length);
  expect(phantom.map((f) => f.edge).sort()).toEqual(["bottom", "left", "right", "top"]);
  expect(phantom.every((f) => f.problem.includes("missing"))).toBe(true);

  // 2. Unexpected additional bounding box, aligned with the grid: one drawn Field is not expected.
  const dropped = at(20), withoutOne = base.filter((_, index) => index !== dropped);
  const extra = problems(withoutOne);
  expect(extra.length).toBeGreaterThanOrEqual(2);
  expect(extra.every((f) => f.problem === "unexpected extra outline" || f.problem === "outline in the wrong place")).toBe(true);
  expect(extra.some((f) => f.problem === "unexpected extra outline")).toBe(true);

  // 3. Shifted bounding box: same size, 4 document px (1.6 screen px) away.
  const moved = at(50), shifted = base.map((box, index) => index === moved ? { x1: box.x1 + 4, y1: box.y1 + 4, x2: box.x2 + 4, y2: box.y2 + 4 } : box);
  expect(named(problems(shifted), moved + 1).length).toBeGreaterThanOrEqual(3);

  // 4. Incorrect dimensions: right and bottom edges 5 document px short.
  const resizedAt = at(60), resized = base.map((box, index) => index === resizedAt ? { ...box, x2: box.x2 - 5, y2: box.y2 - 5 } : box);
  const wrongSize = named(problems(resized), resizedAt + 1);
  expect(wrongSize.some((f) => f.startsWith("right"))).toBe(true);
  expect(wrongSize.some((f) => f.startsWith("bottom"))).toBe(true);
  expect(wrongSize.some((f) => f.startsWith("left") || f.startsWith("top"))).toBe(false);

  // 5. Incorrect visibility: names still drawn when they must be hidden.
  expect(problems(base, good.labelled, false).length).toBeGreaterThan(base.length);
  expect(differencesOutside(good.hidden, good.labelled, base, { labels: false }).different).toBeGreaterThan(1000);
  //    ...and outlines gone altogether: nothing of an expected layout is found on a frame
  //    whose Fields are elsewhere (every expected box moved half a cell).
  const elsewhere = base.map((box) => ({ x1: box.x1 + 60, y1: box.y1 + 60, x2: box.x2 + 60, y2: box.y2 + 60 }))
    .filter((box) => box.x2 < WIDTH && box.y2 < HEIGHT);
  const lost = problems(elsewhere);
  expect(new Set(lost.map((f) => f.field)).size).toBe(elsewhere.length);

  // 6. Accidental removal of an unrelated Field, on a second real render.
  const removed = at(12), withoutUnrelated = base.filter((_, index) => index !== removed);
  const second = await render(page, request, withoutUnrelated);
  const afterRemoval = auditOutlines(second.hidden, base, { labelsVisible: false, plain, page: samplePage }).findings;
  const gone = afterRemoval.filter((f) => f.field === removed + 1);
  expect(gone.map((f) => f.edge).sort()).toEqual(["bottom", "left", "right", "top"]);
  expect(gone.every((f) => f.problem.includes("missing"))).toBe(true);
  // The same real render audited against what was actually saved is clean.
  expect(describeFindings(auditOutlines(second.hidden, withoutUnrelated, { labelsVisible: false, plain: plainFor(withoutUnrelated), page: samplePage }))).toBe("");

  // 7. Unexpected additional box that is not on the grid, on a third real render: no probe
  //    crosses it, so the frame comparison has to catch it. The stray box has Ground Truth so
  //    that it draws only an outline: without it, its missing-GT triangle (drawn above the box)
  //    would land on the probes of Fields 35 and 42, which this control is not about.
  const stray: Box = { x1: 290, y1: 690, x2: 350, y2: 770 };
  const third = await render(page, request, [...base, stray], [0, base.length]);
  expect(describeFindings(auditOutlines(third.hidden, base, { labelsVisible: false, plain, page: samplePage }))).toBe("");
  expect(differencesOutside(good.hidden, third.hidden, base, { labels: false }).different).toBeGreaterThan(20);
  // Told about the stray box, the comparison is clean again.
  expect(differencesOutside(good.hidden, third.hidden, [...base, stray], { labels: false }).different).toBe(0);
});

// REQ-02: outlines stay 1.25 px on screen when zoomed in. The renderer before REQ-02 drew them
// 1.25 * zoom wide (1.9 px at 1.5x): coverage 1.5 times the expected width, reported as an extra
// outline (accepted range 0.7-1.4). 1.5x still leaves whole Fields on the canvas to measure.
test("outline audit: outlines keep their screen width when zoomed in", async ({ page, request }) => {
  test.setTimeout(120000);
  await render(page, request, base);
  const viewer = page.getByTestId("document-viewer");
  for (let i = 0; i < 12 && Number(await viewer.getAttribute("data-view-scale")) < 1.5; i++)
    await viewer.getByRole("button", { name: "ซูมเข้า", exact: true }).click();
  const frame = await captureFrame(viewer);
  expect(frame.view.scale).toBeGreaterThanOrEqual(1.5);
  // Only Fields wholly on the canvas (with room for the probes) are measured.
  const { x, y, scale } = frame.view, margin = 8;
  const visible = base.map((box, index) => ({ box, index })).filter(({ box }) =>
    x + box.x1 * scale >= margin && y + box.y1 * scale >= margin && x + box.x2 * scale <= frame.width - margin && y + box.y2 * scale <= frame.height - margin);
  expect(visible.length).toBeGreaterThanOrEqual(2);
  const plain = plainFor(base);
  const audit = auditOutlines(frame, visible.map((v) => v.box), { labelsVisible: false, plain: visible.map((v) => plain[v.index]), page: await loadRaster("public/sample-document.png") });
  expect(describeFindings(audit)).toBe("");
  expect(audit.numeric).toBeGreaterThanOrEqual(visible.filter((v) => plain[v.index]).length * 3);
});

test("outline audit: reports the outline that the cached layer used to cut off", async () => {
  // A real frame of the 80-Field grid with names hidden, captured before ReviewFieldLayers
  // gave its cached bitmap slack. The browser truncated that bitmap to whole pixels and the
  // right edge of the right-most column was never drawn and the bottom edge of the last row
  // lost about half of its stroke. A single-patch comparison at the left edge of Field 73
  // (the previous assertion) cannot see either; the audit must report exactly these edges.
  const frame = await frameFromFile("tests/fixtures/outline-right-edge-clipped.png", { scale: 0.3977272727272727, x: 92.63636363636365, y: 32 });
  const boxes = Array.from({ length: 80 }, (_, index) => cell(index));
  // That renderer drew the outline 1.25 * zoom wide on screen (before REQ-02 made it 1.25 px).
  const audit = auditOutlines(frame, boxes, { labelsVisible: false, plain: plainFor(boxes), page: await loadRaster("public/sample-document.png"), stroke: 1.25 * frame.view.scale });
  const reported = audit.findings.map((f) => `${f.field} ${f.edge}: ${f.problem}`).sort();
  expect(reported).toEqual([
    ...[8, 16, 24, 32, 40, 48, 56, 64, 72, 80].map((field) => `${field} right: outline missing`),
    ...[73, 74, 75, 76, 77, 78, 79, 80].map((field) => `${field} bottom: outline partly missing`),
  ].sort());
});
