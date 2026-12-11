import { expect, test, type Page } from "@playwright/test";
import { mockUX } from "./ux-stability-fixture";

// REQ-03 / REQ-04 / REQ-07: Field names and outlines are independent controls (both start shown).
// Hidden outlines keep every Field selectable and the selected Field drawn; with names hidden a
// Field without Ground Truth keeps a shape cue (triangle), not colour alone. Read from Konva.
type Drawn = { labels: string[]; strokes: (string | undefined)[]; markers: { x: number; y: number }[]; selected: { strokeWidth: number; fill: string } | null };

async function drawn(page: Page): Promise<Drawn> {
  return page.evaluate(() => {
    type N = { getLayer: () => { name: () => string } | null; text: () => string; stroke: () => string | undefined; strokeWidth: () => number; fill: () => string; getClientRect: () => { x: number; y: number }; name: () => string; getParent: () => N | null };
    const stages = (window as unknown as { Konva: { stages: { find: (s: string) => N[] }[] } }).Konva.stages;
    const all = (selector: string) => stages.flatMap((s) => s.find(selector));
    const inLayer = (n: N, name: string) => n.getLayer()?.name() === name;
    const fieldRects = all("Rect").filter((n) => inLayer(n, "fixed-review-fields") && n.getParent()?.name() === "global-layout-field");
    const selected = all("Rect").find((n) => inLayer(n, "selected-review-field"));
    return {
      labels: all("Text").filter((n) => inLayer(n, "fixed-review-fields")).map((n) => n.text()),
      strokes: fieldRects.map((n) => n.stroke()),
      markers: all(".missing-gt-marker").map((n) => n.getClientRect()),
      selected: selected ? { strokeWidth: selected.strokeWidth(), fill: selected.fill() } : null,
    };
  });
}

test("names and outlines are independent; hidden outlines stay selectable; missing GT keeps a shape cue", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await mockUX(page, 3, { groundTruth: true });
  (state.record.global_fields as { ground_truth_raw: string | null }[])[1].ground_truth_raw = null; // Field 02 has no GT
  await page.goto("/workflow/ux-case/ground-truth?edit=1");
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  const names = viewer.getByRole("button", { name: "แสดงชื่อ Field", exact: true });
  const outlines = viewer.getByRole("button", { name: "แสดงเส้นกรอบ Field", exact: true });

  // Default look: both shown, every Field outlined and labelled, no marker (the label says "ไม่มี GT").
  await expect(names).toHaveAttribute("aria-pressed", "true");
  await expect(outlines).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await drawn(page)).labels.length).toBe(3);
  let d = await drawn(page);
  expect(d.strokes.every(Boolean)).toBe(true);
  expect(d.markers).toHaveLength(0);
  expect(d.labels.some((t) => /02.*(ไม่มี GT|⚠)/.test(t))).toBe(true);

  // WCAG 2.5.3 label in name: the visible text of each toggle is part of its accessible name in
  // both states (the state itself is aria-pressed, not a changing label).
  const labelInName = async () => {
    for (const toggle of [names, outlines]) {
      const visible = (await toggle.innerText()).trim(), name = await toggle.getAttribute("aria-label");
      expect(visible.length).toBeGreaterThan(0);
      expect(name).toContain(visible);
    }
  };
  await labelInName();

  // Outlines off: names stay, strokes go, the Fields are still selectable.
  await outlines.click();
  await expect(outlines).toHaveAttribute("aria-pressed", "false");
  await labelInName();
  await expect(viewer).toHaveAttribute("data-show-all-fields", "false");
  await expect.poll(async () => (await drawn(page)).strokes.every((s) => !s)).toBe(true);
  expect((await drawn(page)).labels).toHaveLength(3);
  const canvas = viewer.locator(".konvajs-content"), box = (await canvas.boundingBox())!;
  const view = { s: Number(await viewer.getAttribute("data-view-scale")), x: Number(await viewer.getAttribute("data-view-x")), y: Number(await viewer.getAttribute("data-view-y")) };
  await page.mouse.click(box.x + view.x + 185 * view.s, box.y + view.y + 25 * view.s); // inside Field 03 (155,5 – 215,35)
  await expect(viewer).toHaveAttribute("data-active-field", "f3");
  // REQ-04: the selected Field is drawn even with outlines off, by a thicker stroke and a fill.
  d = await drawn(page);
  expect(d.selected).not.toBeNull();
  expect(d.selected!.strokeWidth).toBeGreaterThan(1.25);
  expect(d.selected!.fill).toMatch(/rgba\(.*0\.1/);

  // Names off too: no labels; Field 02 (no GT) keeps its triangle, the others have none.
  await names.click();
  await expect(names).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await drawn(page)).labels.length).toBe(0);
  d = await drawn(page);
  expect(d.markers).toHaveLength(1);
  const field2Left = box.x + view.x + 80 * view.s, field3Left = box.x + view.x + 155 * view.s;
  expect(d.markers[0].x + box.x).toBeGreaterThanOrEqual(field2Left - 2);
  expect(d.markers[0].x + box.x).toBeLessThan(field3Left);

  // Outlines back, names still off: strokes return, the marker stays; names back: marker gone.
  await outlines.click();
  await expect.poll(async () => (await drawn(page)).strokes.every(Boolean)).toBe(true);
  expect((await drawn(page)).markers).toHaveLength(1);
  await names.click();
  await expect.poll(async () => (await drawn(page)).markers.length).toBe(0);
  expect((await drawn(page)).labels).toHaveLength(3);
});

// A toolbar that wraps onto two rows must push the canvas down, not slide under it: every
// toolbar button is the topmost element at its own centre. 1180 px is where the GT step's
// viewer is narrowest on a laptop. In a narrow viewer the two toggles show icons only.
for (const [width, height] of [[1180, 850], [1280, 800], [1440, 1000], [1024, 700]] as const) {
  for (const stage of ["ground-truth", "layout"] as const) {
    test(`viewer toolbar is not covered by the canvas (${stage}, ${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await mockUX(page, 3, { groundTruth: true });
      await page.goto(`/workflow/ux-case/${stage}${stage === "ground-truth" ? "?edit=1" : ""}`);
      const viewer = page.getByTestId("document-viewer");
      await expect(viewer).toHaveAttribute("aria-busy", "false");
      const buttons = viewer.getByRole("toolbar").getByRole("button");
      expect(await buttons.count()).toBeGreaterThan(3);
      await viewer.getByRole("button", { name: "แสดงเส้นกรอบ Field", exact: true }).scrollIntoViewIfNeeded();
      const covered = await buttons.evaluateAll((list) => list.flatMap((button) => {
        const r = button.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return top && button.contains(top) ? [] : [`${button.getAttribute("aria-label") ?? button.textContent} under ${top?.tagName}`];
      }));
      expect(covered).toEqual([]);
      for (const name of ["แสดงชื่อ Field", "แสดงเส้นกรอบ Field"]) {
        const toggle = viewer.getByRole("button", { name, exact: true });
        await expect(toggle).toHaveAttribute("title", /.+/); // the tooltip names it when only the icon shows
      }
    });
  }
}
