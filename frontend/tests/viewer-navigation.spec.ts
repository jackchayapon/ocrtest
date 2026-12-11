import { expect, test, type Locator, type Page } from "@playwright/test";
import { mockUX } from "./ux-stability-fixture";

// REQ-01 / pan vs ROI editing on the shared DocumentViewer (mock document 600 x 400):
// Fit shows the whole page, Ctrl + wheel and pinch zoom around the pointer / fingers, keyboard
// navigation, and panning that starts on a Field never edits it. Values come from the viewer's
// data-view-* attributes and the ROI readout, not from screenshots.
const DOC = { width: 600, height: 400 };
type View = { scale: number; x: number; y: number };

const readView = async (viewer: Locator): Promise<View> => ({
  scale: Number(await viewer.getAttribute("data-view-scale")),
  x: Number(await viewer.getAttribute("data-view-x")),
  y: Number(await viewer.getAttribute("data-view-y")),
});
const frame = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

/** Wait until the view has stopped changing (the canvas resizes once more as the page settles). */
async function settled(page: Page, viewer: Locator): Promise<View> {
  let last = "";
  await expect.poll(async () => {
    await frame(page);
    await page.waitForTimeout(150);
    const now = JSON.stringify(await readView(viewer)), same = now === last;
    last = now;
    return same;
  }, { timeout: 10000 }).toBe(true);
  return JSON.parse(last) as View;
}

async function openLayout(page: Page) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mockUX(page, 2, { groundTruth: true });
  await page.goto("/workflow/ux-case/layout");
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  const canvas = viewer.locator(".konvajs-content");
  await expect(canvas).toBeVisible();
  await settled(page, viewer);
  return { viewer, canvas };
}

/** Screen position (page CSS px) of a document point under the current view. */
async function toScreen(viewer: Locator, canvas: Locator, x: number, y: number) {
  const box = (await canvas.boundingBox())!, view = await readView(viewer);
  return { x: box.x + view.x + x * view.scale, y: box.y + view.y + y * view.scale };
}

test("Fit shows the whole document inside the canvas", async ({ page }) => {
  const { viewer, canvas } = await openLayout(page);
  await viewer.getByRole("button", { name: "ซูมเข้า", exact: true }).click();
  await viewer.getByRole("button", { name: "พอดีกับหน้าจอ", exact: true }).click();
  await frame(page);
  const view = await readView(viewer), box = (await canvas.boundingBox())!;
  expect(view.x).toBeGreaterThanOrEqual(0);
  expect(view.y).toBeGreaterThanOrEqual(0);
  expect(view.x + DOC.width * view.scale).toBeLessThanOrEqual(box.width + 0.5);
  expect(view.y + DOC.height * view.scale).toBeLessThanOrEqual(box.height + 0.5);
  // ...and it is a fit, not merely small: one side uses the available space (32 px margins).
  expect(Math.max(DOC.width * view.scale / (box.width - 64), DOC.height * view.scale / (box.height - 64))).toBeCloseTo(1, 2);
});

test("Ctrl + wheel zooms around the pointer", async ({ page }) => {
  const { viewer, canvas } = await openLayout(page);
  const target = { x: 400, y: 260 }; // a document point away from the centre
  const at = await toScreen(viewer, canvas, target.x, target.y);
  const before = await readView(viewer);
  await page.mouse.move(at.x, at.y);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -120);
  await page.keyboard.up("Control");
  await expect.poll(async () => (await readView(viewer)).scale).toBeGreaterThan(before.scale * 1.2);
  const after = await toScreen(viewer, canvas, target.x, target.y);
  expect(Math.abs(after.x - at.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.y - at.y)).toBeLessThanOrEqual(1);
});

test("keyboard: + zooms, arrows pan, 0 fits again", async ({ page }) => {
  const { viewer } = await openLayout(page);
  const fitted = await readView(viewer);
  const surface = viewer.locator('[role="group"][tabindex="0"]').first();
  await surface.focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press("+");
  await expect.poll(async () => (await readView(viewer)).scale).toBeCloseTo(fitted.scale * 1.25 ** 3, 3);
  const zoomed = await readView(viewer);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => (await readView(viewer)).x).toBeCloseTo(zoomed.x + 40, 3);
  await page.keyboard.press("ArrowUp");
  await expect.poll(async () => (await readView(viewer)).y).toBeCloseTo(zoomed.y + 40, 3);
  await page.keyboard.press("0");
  await expect.poll(() => readView(viewer)).toEqual(fitted);
});

test("dragging from a Field with the middle button pans and does not edit it; a left drag on an unselected Field edits nothing", async ({ page }) => {
  const { viewer, canvas } = await openLayout(page);
  const roi = async () => (await viewer.getByText(/^พื้นที่ที่เลือก \(ROI\) \(/).textContent())!.match(/\d+/g)!.slice(0, 4).map(Number);
  // Zoom in around Field 1 (document box 5,5 – 65,35) so the page is larger than the canvas.
  const start = await toScreen(viewer, canvas, 35, 20);
  await page.mouse.move(start.x, start.y);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -240);
  await page.keyboard.up("Control");
  await settled(page, viewer);
  // Select Field 1 by clicking it.
  const f1 = await toScreen(viewer, canvas, 35, 20);
  await page.mouse.click(f1.x, f1.y);
  await expect(viewer.getByText(/^พื้นที่ที่เลือก \(ROI\) \(/)).toBeVisible();
  const selected = await roi(), before = await settled(page, viewer);
  await page.mouse.move(f1.x, f1.y);
  await page.mouse.down({ button: "middle" });
  // Towards the top-left: zoomed around the page corner, the view is already at its right/bottom limit.
  await page.mouse.move(f1.x - 60, f1.y - 40, { steps: 6 });
  await page.mouse.up({ button: "middle" });
  await frame(page);
  const panned = await readView(viewer);
  expect(panned.scale).toBe(before.scale);
  // The page follows the pointer (60, 40) one to one; a Konva drag of the box would stop the pan.
  expect(Math.abs(panned.x - (before.x - 60))).toBeLessThanOrEqual(1);
  expect(Math.abs(panned.y - (before.y - 40))).toBeLessThanOrEqual(1);
  expect(await roi()).toEqual(selected);

  // Left drag that starts on Field 2 (not selected): it may select Field 2 (press and release on
  // the box is a click), but neither box moves or changes size.
  const f2 = await toScreen(viewer, canvas, 110, 20);
  await page.mouse.move(f2.x, f2.y);
  await page.mouse.down();
  await page.mouse.move(f2.x + 30, f2.y + 15, { steps: 6 });
  await page.mouse.up();
  await frame(page);
  expect([selected, [80, 5, 140, 35]]).toContainEqual(await roi());
  const f2Now = await toScreen(viewer, canvas, 110, 20);
  await page.mouse.click(f2Now.x, f2Now.y);
  await expect.poll(roi).toEqual([80, 5, 140, 35]);
  const f1Now = await toScreen(viewer, canvas, 35, 20);
  await page.mouse.click(f1Now.x, f1Now.y);
  await expect.poll(roi).toEqual(selected);
});

test.describe("touch", () => {
  test.use({ hasTouch: true });
  // Multi-touch is driven through Chromium DevTools (CDP); other engines cannot run these. They are
  // reported as not run there, not as passed.
  test.skip(({ browserName }) => browserName !== "chromium", "CDP touch input is Chromium-only");
  // A one-finger drag of the selected box edits it (control); the same drag turned into a pinch by
  // a second finger is cancelled: the box returns to its saved ROI and nothing is persisted.
  for (const pinch of [false, true]) test(`one-finger drag of the selected Field ${pinch ? "that becomes a pinch saves nothing" : "moves it (control)"}`, async ({ page }) => {
    const { viewer, canvas } = await openLayout(page);
    const roi = async () => (await viewer.getByText(/^พื้นที่ที่เลือก \(ROI\) \(/).textContent())!.match(/\d+/g)!.slice(0, 4).map(Number);
    const f1 = await toScreen(viewer, canvas, 35, 20);
    await page.touchscreen.tap(f1.x, f1.y);
    await expect.poll(roi).toEqual([5, 5, 65, 35]);
    const before = await settled(page, viewer);
    const cdp = await page.context().newCDPSession(page);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", points: { x: number; y: number }[]) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, i) => ({ ...p, id: i + 1 })) });
    await send("touchStart", [f1]);
    for (let i = 1; i <= 4; i++) await send("touchMove", [{ x: f1.x + 8 * i, y: f1.y + 6 * i }]);
    const moved = { x: f1.x + 32, y: f1.y + 24 };
    if (pinch) {
      await send("touchStart", [moved, { x: moved.x + 60, y: moved.y }]);
      for (const d of [80, 100, 120]) await send("touchMove", [moved, { x: moved.x + d, y: moved.y }]);
    }
    await send("touchEnd", []);
    await frame(page);
    if (pinch) {
      await expect.poll(roi).toEqual([5, 5, 65, 35]);
      expect((await readView(viewer)).scale).toBeGreaterThan(before.scale * 1.5); // the pinch still zoomed
    } else {
      await expect.poll(async () => (await roi())[0]).toBeGreaterThan(5); // the drag moved the box
    }
  });
  // Review finding: Konva arms a drag on touchstart ("ready") and starts it only after the finger
  // has moved 3 px, and it arms a new drag for a second finger that lands on the box. Neither may
  // move or save the box during a pinch.
  for (const path of ["both fingers land on the box before the first one moves", "a second finger lands on a box already being dragged"] as const)
    test(`pinch on the selected Field saves nothing: ${path}`, async ({ page }) => {
      const { viewer, canvas } = await openLayout(page);
      const roi = async () => (await viewer.getByText(/^พื้นที่ที่เลือก \(ROI\) \(/).textContent())!.match(/\d+/g)!.slice(0, 4).map(Number);
      const f1 = await toScreen(viewer, canvas, 35, 20);
      await page.touchscreen.tap(f1.x, f1.y);
      await expect.poll(roi).toEqual([5, 5, 65, 35]);
      const before = await settled(page, viewer);
      const cdp = await page.context().newCDPSession(page);
      const send = (type: "touchStart" | "touchMove" | "touchEnd", points: { x: number; y: number }[]) =>
        cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, i) => ({ ...p, id: i + 1 })) });
      let a: { x: number; y: number }, b: { x: number; y: number };
      if (path === "both fingers land on the box before the first one moves") {
        a = await toScreen(viewer, canvas, 15, 20); b = await toScreen(viewer, canvas, 55, 20);
        await send("touchStart", [a]);
        await send("touchStart", [a, b]); // finger 1 has not moved: its drag is only armed
      } else {
        await send("touchStart", [f1]);
        for (let i = 1; i <= 4; i++) await send("touchMove", [{ x: f1.x + 8 * i, y: f1.y + 6 * i }]);
        a = { x: f1.x + 32, y: f1.y + 24 }; b = { x: a.x + 12, y: a.y }; // finger 2 lands on the moved box
        await send("touchStart", [a, b]);
      }
      for (let i = 1; i <= 8; i++) await send("touchMove", [{ x: a.x - 6 * i, y: a.y }, { x: b.x + 6 * i, y: b.y + 2 * i }]);
      await send("touchEnd", []);
      await frame(page);
      await expect.poll(roi).toEqual([5, 5, 65, 35]);
      expect((await readView(viewer)).scale).toBeGreaterThan(before.scale * 1.3); // the pinch zoomed
    });
  test("two-finger pinch zooms around the fingers' midpoint", async ({ page }) => {
    const { viewer, canvas } = await openLayout(page);
    const box = (await canvas.boundingBox())!, before = await readView(viewer);
    const mid = { x: box.x + box.width / 2 + 40, y: box.y + box.height / 2 + 20 };
    const docAtMid = { x: (mid.x - box.x - before.x) / before.scale, y: (mid.y - box.y - before.y) / before.scale };
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", d: number) => cdp.send("Input.dispatchTouchEvent", {
      type, touchPoints: type === "touchEnd" ? [] : [{ x: mid.x - d, y: mid.y, id: 1 }, { x: mid.x + d, y: mid.y, id: 2 }],
    });
    await touch("touchStart", 40);
    for (const d of [50, 60, 70, 80]) await touch("touchMove", d);
    await touch("touchEnd", 0);
    await frame(page);
    const after = await readView(viewer);
    expect(after.scale / before.scale).toBeCloseTo(2, 1);
    expect(Math.abs(box.x + after.x + docAtMid.x * after.scale - mid.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.y + after.y + docAtMid.y * after.scale - mid.y)).toBeLessThanOrEqual(1);
  });
});

test("GT navigation, reload and switching steps keep the user's zoom", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mockUX(page, 10, { groundTruth: true });
  await page.goto("/workflow/ux-case/ground-truth?edit=1");
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  for (let i = 0; i < 2; i++) await viewer.getByRole("button", { name: "ซูมเข้า", exact: true }).click();
  await frame(page);
  const zoomed = await readView(viewer);
  // Jumping to a Field from the text preview selects it and focuses its input; the view stays.
  for (const n of ["05", "10", "01"]) {
    await page.getByRole("button", { name: `ดูกรอบ Field ${n}`, exact: true }).click();
    await expect(page.getByLabel(`Ground Truth Field ${n}`, { exact: true })).toBeFocused();
    await frame(page);
    expect(await readView(viewer)).toEqual(zoomed);
  }
  await page.reload();
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  await expect.poll(async () => (await readView(viewer)).scale).toBe(zoomed.scale);
  // Other steps show the same document at the zoom the user chose (the position may be
  // re-constrained to the other step's canvas size).
  for (const step of ["layout", "pipelines", "ground-truth?edit=1"]) {
    await page.goto(`/workflow/ux-case/${step}`);
    await expect(viewer).toHaveAttribute("aria-busy", "false");
    await expect.poll(async () => (await readView(viewer)).scale, { message: step }).toBe(zoomed.scale);
  }
});
