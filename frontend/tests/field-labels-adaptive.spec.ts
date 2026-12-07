import { expect, test, type Page } from "@playwright/test";
import { t } from "../lib/i18n/th";
import { compactLabel, fitLabel, fullLabel } from "../lib/field-label";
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
  if (hidden) await expect(page.getByTestId("field-labels-hidden")).toHaveText(` · ซ่อนป้าย ${hidden} รายการที่ชิดกันเกินไป ซูมเข้าเพื่อดู`);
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
