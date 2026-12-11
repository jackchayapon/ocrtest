import { expect, test, type Page } from "@playwright/test";
import { t } from "../lib/i18n/th";
import { compactLabel, fitLabel, fullLabel, labelRect, markerPosition } from "../lib/field-label";
import { mockUX } from "./ux-stability-fixture";

// V-07 / REQ-03: Field labels adapt to the box width on screen. Read from the Konva nodes the
// page actually drew (window.Konva), not from screenshots. A badge is its white tag and border;
// the soft drop shadow around it is not part of the badge.
type Drawn = { text: string; x: number; y: number; width: number; height: number };

async function labels(page: Page, layer: string): Promise<Drawn[]> {
  return page.evaluate((name) => {
    const konva = (window as unknown as { Konva: { stages: { find: (s: string) => { getLayer: () => { name: () => string } | null; text: () => string; getParent: () => { getClientRect: (options: { skipShadow: boolean }) => { x: number; y: number; width: number; height: number } } }[] }[] } }).Konva;
    return konva.stages.flatMap((stage) => stage.find("Text")).filter((node) => node.getLayer()?.name() === name)
      .map((node) => ({ text: node.text(), ...node.getParent().getClientRect({ skipShadow: true }) }));
  }, layer);
}

const overlaps = (list: Drawn[]) => {
  const found: string[] = [];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i], b = list[j];
    const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x), h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    if (w > 1 && h > 1) found.push(`${a.text} × ${b.text}`);
  }
  return found;
};

test("label text choice: full when it fits, number + status symbol otherwise", () => {
  const measure = (text: string) => Array.from(text).length * 6;
  const parts = { name: "Field 07", index: 7, missing: true, error: false };
  expect(fullLabel(parts)).toBe("Field 07 · ไม่มี GT");
  expect(compactLabel(parts)).toBe("07 ⚠");
  expect(compactLabel({ ...parts, missing: false, error: true })).toBe("07 ✕");
  expect(fitLabel(parts, 500, measure)).toBe("Field 07 · ไม่มี GT");
  expect(fitLabel(parts, 40, measure)).toBe("07 ⚠");
  expect(compactLabel({ name: "ไม่จับคู่", index: null, missing: false, error: false })).toBe("ไม่จับคู่");
});

for (const width of [1440, 768, 390]) test(`80 Fields at ${width}px: readable numbers, no overlapping labels, status without colour`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const state = await mockUX(page, 80, { groundTruth: true });
  for (const [i, field] of (state.record.global_fields as { ground_truth_raw: string | null }[]).entries()) if (i % 3 === 0) field.ground_truth_raw = null;
  await page.goto("/workflow/ux-case/ground-truth?edit=1");
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer.locator("canvas").first()).toBeVisible();
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  await viewer.getByRole("button", { name: t("Fit document to view"), exact: true }).click();
  // Drawn labels plus the hidden count the legend reports account for all 80 Fields.
  await expect.poll(async () => {
    const note = page.getByTestId("field-labels-hidden");
    const hiddenCount = (await note.count()) ? Number((await note.innerText()).match(/\d+/)?.[0]) : 0;
    return (await labels(page, "fixed-review-fields")).length + hiddenCount;
  }).toBe(80);
  const fitted = await labels(page, "fixed-review-fields");
  expect(overlaps(fitted), "overlapping labels at fit").toEqual([]);
  // Every drawn label is readable and carries its status as text. On desktop and tablet every Field
  // has one; on a phone a whole page leaves boxes closer than a badge, so labels that would cover
  // another are left out and the legend states how many (all 80 outlines stay drawn).
  const hidden = 80 - fitted.length;
  for (let i = 0; i < 80; i++) {
    const number = String(i + 1).padStart(2, "0"), label = fitted.find((l) => l.text.startsWith(number) || l.text.startsWith(`Field ${number}`));
    if (width >= 768) expect(label, `label for Field ${number}`).toBeTruthy();
    if (!label) continue;
    if (i % 3 === 0) expect(label.text).toMatch(/⚠|ไม่มี GT/);
    else expect(label.text).not.toMatch(/⚠|ไม่มี GT/);
  }
  await expect(page.getByTestId("field-label-legend")).toContainText("ไม่มี GT");
  if (hidden) await expect(page.getByTestId("field-labels-hidden")).toHaveText(` · ซ่อนป้าย ${hidden} รายการที่ชิดกันเกินไป (▲ = ไม่มี GT) ซูมเข้าเพื่อดู`);
  else await expect(page.getByTestId("field-labels-hidden")).toHaveCount(0);
  expect(fitted.length, "most labels still drawn").toBeGreaterThan(width >= 768 ? 79 : 0);
  if (width === 390) await page.screenshot({ path: "test-results/field-labels/fit-390.png" });
  if (width === 1440) await page.screenshot({ path: "test-results/field-labels/fit-1440.png" });

  // Zoomed in, boxes are wide enough for the full text (a phone starts from a smaller fit zoom).
  for (let i = 0; i < (width >= 768 ? 4 : 6); i++) await viewer.getByRole("button", { name: t("Zoom in"), exact: true }).click();
  await expect.poll(async () => (await labels(page, "fixed-review-fields")).some((l) => l.text === "Field 01 · ไม่มี GT")).toBe(true);
  expect(overlaps(await labels(page, "fixed-review-fields")), "overlapping labels zoomed").toEqual([]);
  if (hidden) expect((await labels(page, "fixed-review-fields")).length, "zooming in reveals hidden labels").toBeGreaterThan(fitted.length);
  if (width !== 768) await page.screenshot({ path: `test-results/field-labels/zoomed-${width}.png` });
});

test("the triangle of a Field without GT keeps clear of drawn labels", () => {
  const measure = (text: string) => Array.from(text).length * 6;
  const box = { x1: 100, y1: 100, x2: 160, y2: 130 };
  const centre = (p: { x: number; y: number }) => [p.x, p.y];
  // Nothing drawn nearby: above the top-left corner, where it always was (names hidden).
  expect(centre(markerPosition(box, [], 1))).toEqual([108, 91]);
  expect(centre(markerPosition(box, [], 2))).toEqual([208, 191]); // screen px: 8 right of, 9 above the corner
  // The box below-left neighbour's badge lies over that place: first free inner corner instead.
  const above = labelRect({ x1: 100, y1: 105 }, { text: "17", inside: false }, 1, measure); // y 81..105, x 100..126
  expect(centre(markerPosition(box, [above], 1))).toEqual([152, 108]); // top-left corner is under the badge too; top-right is free
  const wide = { x: 90, y: 70, w: 80, h: 44 }; // y 70..114: covers the place above and both top corners, not the bottom ones
  expect(centre(markerPosition(box, [wide], 1))).toEqual([108, 122]);
  // Nothing free: the place a label covers least. This badge (x 90..150, y 70..126) covers the
  // place above and the top-left corner fully, the bottom-left one by 12 x 10 px, the top-right
  // one by 4 x 12 px and the bottom-right one by 4 x 10 px.
  expect(centre(markerPosition(box, [{ x: 90, y: 70, w: 60, h: 56 }], 1))).toEqual([152, 122]);
  // Everything covered alike: the usual place, so the Field never loses its mark.
  expect(centre(markerPosition(box, [{ x: 0, y: 0, w: 500, h: 500 }], 1))).toEqual([108, 91]);
  expect(centre(markerPosition({ x1: 0, y1: 0, x2: 60, y2: 30 }, [], 1))).toEqual([8, 7]); // clamped to the page top
});

// VWR-4: names are shown, but a label that would cover another one is left out. At c86cb8e the
// triangle was drawn only when all names were hidden, so such a Field without GT had no sign at
// all of its state beyond the colour of its outline.
test("a Field without GT whose label is left out for space keeps the triangle", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 1000 });
  const state = await mockUX(page, 80, { groundTruth: true });
  const WITHOUT_GT = 27; // Fields 1, 4, 7, ... 79
  for (const [i, field] of (state.record.global_fields as { ground_truth_raw: string | null }[]).entries()) if (i % 3 === 0) field.ground_truth_raw = null;
  await page.goto("/workflow/ux-case/ground-truth?edit=1");
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  await viewer.getByRole("button", { name: t("Fit document to view"), exact: true }).click();
  await expect(page.getByTestId("field-labels-hidden")).toBeVisible();
  const markers = () => page.evaluate(() => {
    type N = { getAbsoluteZIndex: () => number; getClientRect: () => { x: number; y: number; width: number; height: number } };
    const konva = (window as unknown as { Konva: { stages: { find: (s: string) => N[] }[] } }).Konva;
    const lowestLabel = Math.min(...konva.stages.flatMap((stage) => stage.find("Text")).map((node) => node.getAbsoluteZIndex()));
    return konva.stages.flatMap((stage) => stage.find(".missing-gt-marker")).map((node) => ({ underLabels: node.getAbsoluteZIndex() < lowestLabel, ...node.getClientRect() }));
  });
  const labelled = (await labels(page, "fixed-review-fields")).filter((l) => /⚠|ไม่มี GT/.test(l.text)).length;
  expect(labelled, "some labels of Fields without GT are left out at this size").toBeLessThan(WITHOUT_GT);
  const drawn = await markers();
  // One sign per Field without GT: its label when that is drawn, the triangle when it is not.
  expect(drawn).toHaveLength(WITHOUT_GT - labelled);
  expect(drawn.every((m) => m.width >= 8)).toBe(true); // drawn at a visible size, not a dot
  // Labels are drawn over the marks, never the other way round: a mark cannot hide a Field's number.
  expect(drawn.every((m) => m.underLabels)).toBe(true);
  // In this layout (boxes 29 x 15 px, badges 22 px high) labels cover most of every box. How much
  // of each mark stays in view is recorded with the screenshot, which was looked at.
  const badges = await labels(page, "fixed-review-fields");
  const hiddenShare = drawn.map((m) => Math.max(0, ...badges.map((b) =>
    Math.max(0, Math.min(m.x + m.width, b.x + b.width) - Math.max(m.x, b.x)) * Math.max(0, Math.min(m.y + m.height, b.y + b.height) - Math.max(m.y, b.y)))) / (m.width * m.height));
  test.info().annotations.push({ type: "marks at least half in view", description: `${hiddenShare.filter((share) => share <= 0.5).length} of ${drawn.length}` });
  expect(hiddenShare.filter((share) => share <= 0.5).length).toBeGreaterThan(0);
  await expect(page.getByTestId("field-labels-hidden")).toContainText("▲ = ไม่มี GT");
  await page.screenshot({ path: "test-results/field-labels/vwr4-390.png" });

  // Names hidden altogether: every Field without GT has the triangle (unchanged behaviour).
  await viewer.getByRole("button", { name: "แสดงชื่อ Field", exact: true }).click();
  await expect.poll(async () => (await markers()).length).toBe(WITHOUT_GT);
});

test("the selected Field always shows its full label, and hiding names keeps every box selectable", async ({ page }) => {
  const state = await mockUX(page, 80, { groundTruth: true });
  (state.record.global_fields[32] as { ground_truth_raw: string | null }).ground_truth_raw = null;
  await page.goto("/workflow/ux-case/ground-truth?edit=1");
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  await page.getByLabel("Ground Truth Field 33", { exact: true }).focus();
  await expect.poll(async () => (await labels(page, "selected-review-field")).map((l) => l.text)).toEqual(["Field 33 · ไม่มี GT •"]);
  await viewer.getByRole("button", { name: "แสดงชื่อ Field", exact: true }).click();
  await expect.poll(async () => (await labels(page, "fixed-review-fields")).length).toBe(0);
  await expect(page.getByTestId("field-label-legend")).toBeHidden();
  const boxes = await page.evaluate(() => (window as unknown as { Konva: { stages: { find: (s: string) => unknown[] }[] } }).Konva.stages.flatMap((s) => s.find(".global-layout-field")).length);
  expect(boxes).toBe(80);
});
