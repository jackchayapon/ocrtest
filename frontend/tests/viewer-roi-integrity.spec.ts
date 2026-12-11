import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { mockUX } from "./ux-stability-fixture";

// V3.1 viewer integrity (VWR-1, VWR-2, VWR-5, VWR-6): input that is not an edit never changes a ROI.
// Every test drives the real viewer with real pointer / touch input and then reads three things:
// the ROI read-out, the geometry of the Konva node itself, and whether the layout became unsaved.
//
// Mock document 600 x 400 with Field 1 at (5,5)-(65,35) and Field 2 at (80,5)-(140,35).
type View = { scale: number; x: number; y: number };
type P = { x: number; y: number };
const F1 = [5, 5, 65, 35], F2 = [80, 5, 140, 35];

const readView = async (viewer: Locator): Promise<View> => ({
  scale: Number(await viewer.getAttribute("data-view-scale")),
  x: Number(await viewer.getAttribute("data-view-x")),
  y: Number(await viewer.getAttribute("data-view-y")),
});
const frame = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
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
async function toScreen(viewer: Locator, canvas: Locator, x: number, y: number): Promise<P> {
  const box = (await canvas.boundingBox())!, view = await readView(viewer);
  return { x: box.x + view.x + x * view.scale, y: box.y + view.y + y * view.scale };
}
const readout = (viewer: Locator) => async () => (await viewer.getByText(/^พื้นที่ที่เลือก \(ROI\) \(/).textContent())!.match(/\d+/g)!.slice(0, 4).map(Number);

/** The editable box as Konva holds it: position, size and any scale a transform left on it. */
const node = (page: Page) => page.evaluate(() => {
  type N = { x(): number; y(): number; width(): number; height(): number; scaleX(): number; scaleY(): number };
  type S = { find(selector: string): N[] };
  const stage = (window as unknown as { Konva: { stages: S[] } }).Konva.stages.find((s) => s.find(".test-region").length)!;
  const r = stage.find(".test-region")[0];
  return [r.x(), r.y(), r.x() + r.width() * r.scaleX(), r.y() + r.height() * r.scaleY()].map((v) => Math.round(v * 100) / 100);
});
/** Page position of a resize handle of the selected box, read from the Transformer itself. */
const handle = (page: Page, name = "bottom-right") => page.evaluate((anchorName) => {
  type A = { getAbsolutePosition(): { x: number; y: number } };
  type T = { findOne(selector: string): A };
  type S = { find(selector: string): T[]; container(): HTMLElement };
  const stage = (window as unknown as { Konva: { stages: S[] } }).Konva.stages.find((s) => s.find("Transformer").length)!;
  const at = stage.find("Transformer")[0].findOne("." + anchorName).getAbsolutePosition(), box = stage.container().getBoundingClientRect();
  return { x: box.left + at.x, y: box.top + at.y };
}, name);

async function openLayout(page: Page, mode: "internal" | "public" = "internal") {
  await page.setViewportSize({ width: 1440, height: 1000 });
  if (mode === "public") await page.addInitScript(() => { (window as unknown as { __ocrlabDragCancel: string }).__ocrlabDragCancel = "public"; });
  await mockUX(page, 2, { groundTruth: true });
  const saves: string[] = [];
  page.on("request", (r) => { if (r.method() === "PUT" && r.url().endsWith("/global-fields")) saves.push(r.url()); });
  await page.goto("/workflow/ux-case/layout");
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  const canvas = viewer.locator(".konvajs-content");
  await expect(canvas).toBeVisible();
  await settled(page, viewer);
  const unsaved = page.getByText("มีการแก้ไขที่ยังไม่ได้บันทึก"), draft = page.getByRole("button", { name: "บันทึก Layout ฉบับร่าง", exact: true });
  /** Nothing was edited: read-out, Konva node, unsaved marker, draft button and requests all agree. */
  const untouched = async (roi = F1) => {
    await frame(page);
    await expect.poll(readout(viewer)).toEqual(roi);
    expect(await node(page)).toEqual(roi);
    await expect(unsaved).toHaveCount(0);
    await expect(draft).toBeDisabled();
    expect(saves).toEqual([]);
  };
  return { viewer, canvas, unsaved, draft, untouched };
}

async function zoomAndSelectField1(page: Page, viewer: Locator, canvas: Locator) {
  const start = await toScreen(viewer, canvas, 35, 20);
  await page.mouse.move(start.x, start.y);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -240);
  await page.keyboard.up("Control");
  await settled(page, viewer);
  const f1 = await toScreen(viewer, canvas, 35, 20);
  await page.mouse.click(f1.x, f1.y);
  await expect.poll(readout(viewer)).toEqual(F1);
  return settled(page, viewer);
}

for (const button of ["middle", "right"] as const)
  test(`VWR-1: a ${button}-button drag on a resize handle of the selected Field changes nothing${button === "middle" ? " and pans" : ""}; the left button still resizes`, async ({ page }) => {
    const { viewer, canvas, unsaved, draft, untouched } = await openLayout(page);
    const before = await zoomAndSelectField1(page, viewer, canvas);
    const grip = await handle(page);
    const corner = await toScreen(viewer, canvas, 65, 35);
    expect(Math.abs(grip.x - corner.x) + Math.abs(grip.y - corner.y)).toBeLessThanOrEqual(2); // the handle is where the ROI corner is
    await page.mouse.move(grip.x, grip.y);
    await page.mouse.down({ button });
    await page.mouse.move(grip.x - 60, grip.y - 40, { steps: 8 });
    expect(await node(page), "the box must not change while the button is held").toEqual(F1);
    await page.mouse.up({ button });
    await untouched();
    const after = await readView(viewer);
    expect(after.scale).toBe(before.scale);
    if (button === "middle") {
      // The page follows the pointer one to one: the press reached the viewer as a pan.
      expect(Math.abs(after.x - (before.x - 60))).toBeLessThanOrEqual(1);
      expect(Math.abs(after.y - (before.y - 40))).toBeLessThanOrEqual(1);
    } else expect([after.x, after.y]).toEqual([before.x, before.y]);
    // The same button dragged from inside the selected box does not move it either.
    const inside = await toScreen(viewer, canvas, 35, 20);
    await page.mouse.move(inside.x, inside.y);
    await page.mouse.down({ button });
    await page.mouse.move(inside.x + 30, inside.y + 20, { steps: 6 });
    await page.mouse.up({ button });
    await untouched();

    // Control: the left button on the same handle resizes, and only then is the layout unsaved.
    const again = await handle(page);
    await page.mouse.move(again.x, again.y);
    await page.mouse.down();
    await page.mouse.move(again.x + 30, again.y + 20, { steps: 8 });
    await page.mouse.up();
    await frame(page);
    const resized = await readout(viewer)();
    expect(resized.slice(0, 2)).toEqual([5, 5]);
    expect(resized[2]).toBeGreaterThan(65);
    expect(resized[3]).toBeGreaterThan(35);
    expect(await node(page)).toEqual(resized);
    await expect(unsaved).toBeVisible();
    await expect(draft).toBeEnabled();
  });

test("VWR-6: a middle-button pan that starts on an unselected Field pans, edits nothing and selects nothing", async ({ page }) => {
  const { viewer, canvas, untouched } = await openLayout(page);
  const before = await zoomAndSelectField1(page, viewer, canvas);
  const f2 = await toScreen(viewer, canvas, 110, 20);
  await page.mouse.move(f2.x, f2.y);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(f2.x - 60, f2.y - 40, { steps: 6 });
  await page.mouse.up({ button: "middle" });
  await frame(page);
  const after = await readView(viewer);
  expect(Math.abs(after.x - (before.x - 60))).toBeLessThanOrEqual(1);
  await untouched(); // Field 1 is still the selected one, unchanged
  // A middle click without movement on Field 2 does not select it; a left click does.
  const again = await toScreen(viewer, canvas, 110, 20);
  await page.mouse.click(again.x, again.y, { button: "middle" });
  await untouched();
  await page.mouse.click(again.x, again.y);
  await expect.poll(readout(viewer)).toEqual(F2);
});

test.describe("touch", () => {
  test.use({ hasTouch: true });
  // Multi-touch is driven through Chromium DevTools (CDP); other engines cannot run these. They are
  // reported as not run there, not as passed.
  test.skip(({ browserName }) => browserName !== "chromium", "CDP touch input is Chromium-only");

  async function start(page: Page, mode: "internal" | "public") {
    const opened = await openLayout(page, mode), { viewer, canvas } = opened;
    const f1 = await toScreen(viewer, canvas, 35, 20);
    await page.touchscreen.tap(f1.x, f1.y);
    await expect.poll(readout(viewer)).toEqual(F1);
    const before = await settled(page, viewer);
    const cdp = await page.context().newCDPSession(page);
    // touchStart/touchMove list every finger on the screen after the event; touchEnd/touchCancel list
    // the fingers that lift (an empty list lifts all). Measured, not assumed:
    // stage9/tools/cdp_touchend_semantics.mjs. V3.1: three tests below listed the finger that stays
    // down, so the other finger lifted and the gesture was not the one their comments describe.
    const send = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", points: (P & { id: number })[]) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
    const used = () => viewer.locator("[data-drag-cancel]").getAttribute("data-drag-cancel");
    return { ...opened, f1, before, send, used };
  }

  // Both ways of cancelling drags: Konva's drag map (the installed version) and public calls only
  // (what an incompatible Konva version would get; forced here with window.__ocrlabDragCancel).
  for (const mode of ["internal", "public"] as const) test.describe(`drag cancellation: ${mode}`, () => {
    test("armed drag, then a pinch; the second finger lifts first and the first keeps moving: nothing is edited", async ({ page }) => {
      const { viewer, canvas, before, send, used, untouched } = await start(page, mode);
      const a = await toScreen(viewer, canvas, 15, 20), b = await toScreen(viewer, canvas, 55, 20);
      await send("touchStart", [{ ...a, id: 1 }]); // on the selected box, not moved: its drag is only armed
      await send("touchStart", [{ ...a, id: 1 }, { ...b, id: 2 }]);
      for (let i = 1; i <= 8; i++) await send("touchMove", [{ x: a.x - 6 * i, y: a.y, id: 1 }, { x: b.x + 6 * i, y: b.y + 2 * i, id: 2 }]);
      const rest = { x: a.x - 48, y: a.y };
      await send("touchEnd", [{ x: b.x + 48, y: b.y + 16, id: 2 }]); // finger 2 leaves; finger 1 is still down
      for (let i = 1; i <= 6; i++) await send("touchMove", [{ x: rest.x + 8 * i, y: rest.y + 5 * i, id: 1 }]);
      expect(await node(page), "the remaining finger must not drag the box").toEqual(F1);
      await send("touchEnd", []);
      await untouched();
      expect(await used()).toBe(mode);
      expect((await readView(viewer)).scale).toBeGreaterThan(before.scale * 1.3); // the pinch zoomed
    });

    test("running drag, then a pinch; the second finger lifts first and the first keeps moving: the box returns to its saved ROI", async ({ page }) => {
      const { viewer, f1, before, send, used, untouched } = await start(page, mode);
      await send("touchStart", [{ ...f1, id: 1 }]);
      for (let i = 1; i <= 4; i++) await send("touchMove", [{ x: f1.x + 8 * i, y: f1.y + 6 * i, id: 1 }]);
      expect((await node(page))[0], "control: the one-finger drag was really moving the box").toBeGreaterThan(5);
      const a = { x: f1.x + 32, y: f1.y + 24 }, b = { x: a.x + 12, y: a.y }; // finger 2 lands on the moved box
      await send("touchStart", [{ ...a, id: 1 }, { ...b, id: 2 }]);
      for (let i = 1; i <= 8; i++) await send("touchMove", [{ x: a.x - 6 * i, y: a.y, id: 1 }, { x: b.x + 6 * i, y: b.y + 2 * i, id: 2 }]);
      const rest = { x: a.x - 48, y: a.y };
      await send("touchEnd", [{ x: b.x + 48, y: b.y + 16, id: 2 }]); // finger 2 leaves; finger 1 is still down
      for (let i = 1; i <= 6; i++) await send("touchMove", [{ x: rest.x + 8 * i, y: rest.y + 5 * i, id: 1 }]);
      expect(await node(page), "the cancelled drag must not resume").toEqual(F1);
      await send("touchEnd", []);
      await untouched();
      expect(await used()).toBe(mode);
      expect((await readView(viewer)).scale).toBeGreaterThan(before.scale * 1.3);
    });

    test("control: after a cancelled gesture a one-finger drag still moves the box and marks the layout unsaved", async ({ page }) => {
      const { viewer, canvas, send, unsaved, draft } = await start(page, mode);
      const a = await toScreen(viewer, canvas, 15, 20), b = await toScreen(viewer, canvas, 55, 20);
      await send("touchStart", [{ ...a, id: 1 }]);
      await send("touchStart", [{ ...a, id: 1 }, { ...b, id: 2 }]);
      await send("touchMove", [{ x: a.x - 6, y: a.y, id: 1 }, { x: b.x + 6, y: b.y, id: 2 }]);
      await send("touchEnd", []);
      await frame(page);
      expect(await node(page)).toEqual(F1);
      const again = await toScreen(viewer, canvas, 35, 20);
      await send("touchStart", [{ ...again, id: 1 }]);
      for (let i = 1; i <= 4; i++) await send("touchMove", [{ x: again.x + 8 * i, y: again.y + 6 * i, id: 1 }]);
      await send("touchEnd", []);
      await frame(page);
      const moved = await readout(viewer)();
      expect(moved[0]).toBeGreaterThan(5);
      expect([moved[2] - moved[0], moved[3] - moved[1]]).toEqual([60, 30]); // moved, not resized
      await expect(unsaved).toBeVisible();
      await expect(draft).toBeEnabled();
    });
  });

  test("VWR-5: a touch cancelled by the system during a drag restores the saved ROI", async ({ page }) => {
    const { f1, send, untouched } = await start(page, "internal");
    await send("touchStart", [{ ...f1, id: 1 }]);
    for (let i = 1; i <= 4; i++) await send("touchMove", [{ x: f1.x + 8 * i, y: f1.y + 6 * i, id: 1 }]);
    expect((await node(page))[0], "control: the drag was moving the box").toBeGreaterThan(5);
    await send("touchCancel", []);
    await untouched();
  });

  test("VWR-5: a touch cancelled by the system during a resize restores the saved ROI", async ({ page }) => {
    const { send, untouched } = await start(page, "internal");
    const grip = await handle(page);
    await send("touchStart", [{ ...grip, id: 1 }]);
    for (let i = 1; i <= 4; i++) await send("touchMove", [{ x: grip.x + 8 * i, y: grip.y + 6 * i, id: 1 }]);
    const during = await node(page);
    expect(during[2], "control: the finger was resizing the box").toBeGreaterThan(65);
    await send("touchCancel", []);
    await untouched();
  });

  // VWR-7: a touch event lists every finger on the screen. One that rests on another part of the
  // page is not the second finger of a pinch on the viewer.
  test("VWR-7: a finger resting outside the viewer does not turn a one-finger drag into a pinch", async ({ page }) => {
    const { viewer, f1, before, send, unsaved, draft } = await start(page, "internal");
    const heading = (await page.getByRole("heading", { name: "จัดการ Global Fields", exact: true }).boundingBox())!;
    const rest = { x: heading.x + 12, y: heading.y + heading.height / 2, id: 1 };
    expect(await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("[data-testid='document-viewer']"), [rest.x, rest.y]), "the resting finger is outside the viewer").toBe(false);
    await send("touchStart", [rest]);
    await send("touchStart", [rest, { ...f1, id: 2 }]); // the only finger on the viewer, on the selected box
    for (let i = 1; i <= 4; i++) await send("touchMove", [rest, { x: f1.x + 8 * i, y: f1.y + 6 * i, id: 2 }]);
    expect((await node(page))[0], "the finger on the box drags it").toBeGreaterThan(5);
    await send("touchEnd", [{ x: f1.x + 32, y: f1.y + 24, id: 2 }]); // the finger on the viewer lifts; the resting one stays down
    await frame(page);
    const moved = await readout(viewer)();
    expect(moved[0]).toBeGreaterThan(5);
    expect([moved[2] - moved[0], moved[3] - moved[1]]).toEqual([60, 30]); // moved, not resized
    await expect(unsaved).toBeVisible();
    await expect(draft).toBeEnabled();
    expect((await readView(viewer)).scale, "no zoom: there was no pinch").toBe(before.scale);
    await send("touchEnd", []);
  });

  // VWR-3 was reported from a harness and could not be reproduced in the application by the
  // reviewer. The gesture as reported, in the application: nothing selected, first finger on a
  // Field, second finger beside it, the first finger lifts first.
  test("VWR-3 (reported, not reproduced): a pinch whose first finger is on an unselected Field and lifts first selects nothing", async ({ page }) => {
    const { viewer, canvas, unsaved, draft } = await openLayout(page);
    const chosen = page.locator("[data-testid='global-field-nav'][aria-pressed='true']");
    await expect(chosen).toHaveCount(0);
    const before = await settled(page, viewer);
    const cdp = await page.context().newCDPSession(page);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", points: (P & { id: number })[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
    const a = await toScreen(viewer, canvas, 110, 20), b = await toScreen(viewer, canvas, 300, 200); // Field 2, empty page
    await send("touchStart", [{ ...a, id: 1 }]);
    await send("touchStart", [{ ...a, id: 1 }, { ...b, id: 2 }]);
    for (let i = 1; i <= 8; i++) await send("touchMove", [{ x: a.x - 4 * i, y: a.y, id: 1 }, { x: b.x + 6 * i, y: b.y + 4 * i, id: 2 }]);
    const rest = { x: b.x + 48, y: b.y + 32 };
    await send("touchEnd", [{ x: a.x - 32, y: a.y, id: 1 }]); // the first finger leaves first
    for (let i = 1; i <= 4; i++) await send("touchMove", [{ x: rest.x + 6 * i, y: rest.y + 4 * i, id: 2 }]);
    await send("touchEnd", []);
    await frame(page);
    expect((await readView(viewer)).scale, "control: the pinch zoomed").toBeGreaterThan(before.scale * 1.1);
    await expect(chosen).toHaveCount(0);
    await expect(unsaved).toHaveCount(0);
    await expect(draft).toBeDisabled();
  });
});

// The same viewer in the legacy single-ROI workspace (real backend, saved ROI 100,200 - 700,400).
test("VWR-1 in the legacy workspace: middle and right drags on a resize handle leave the ROI as saved", async ({ page, request }) => {
  const backend = process.env.E2E_API_URL || "http://127.0.0.1:8100";
  const document = await (await request.post(`${backend}/api/documents`, { multipart: { file: {
    name: "viewer-integrity.png", mimeType: "image/png", buffer: fs.readFileSync(path.resolve("public/sample-document.png")),
  } } })).json();
  const saved = await (await request.post(`${backend}/api/test-cases`, { data: { document_id: document.id, roi: { x1: 100, y1: 200, x2: 700, y2: 400 } } })).json();
  const writes: string[] = [];
  page.on("request", (r) => { if (r.url().includes(`/api/test-cases/${saved.id}`) && r.method() !== "GET") writes.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await page.goto(`/test/${saved.id}`);
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer.getByText(/^พื้นที่ที่เลือก \(ROI\) \(/)).toBeVisible();
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  await viewer.locator(".konvajs-content").scrollIntoViewIfNeeded();
  await settled(page, viewer);
  const roi = readout(viewer);
  expect(await roi()).toEqual([100, 200, 700, 400]);
  for (const button of ["middle", "right"] as const) {
    const grip = await handle(page);
    await page.mouse.move(grip.x, grip.y);
    await page.mouse.down({ button });
    await page.mouse.move(grip.x + 25, grip.y + 20, { steps: 8 });
    expect(await node(page)).toEqual([100, 200, 700, 400]);
    await page.mouse.up({ button });
    await frame(page);
    expect(await roi()).toEqual([100, 200, 700, 400]);
    expect(await node(page)).toEqual([100, 200, 700, 400]);
  }
  expect(writes).toEqual([]);
  // The stored test case still has the ROI it was created with.
  expect((await (await request.get(`${backend}/api/test-cases/${saved.id}`)).json()).roi).toEqual({ x1: 100, y1: 200, x2: 700, y2: 400 });
  // Control: the left button resizes.
  const grip = await handle(page);
  await page.mouse.move(grip.x, grip.y);
  await page.mouse.down();
  await page.mouse.move(grip.x + 20, grip.y + 15, { steps: 8 });
  await page.mouse.up();
  await frame(page);
  const resized = await roi();
  expect(resized[2]).toBeGreaterThan(700);
  expect(resized[3]).toBeGreaterThan(400);
});
