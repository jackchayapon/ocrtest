import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

// The viewer's pinch handling (lib/konva-drag.ts) reads Konva's internal drag map to drop a drag
// that is armed but not started. Konva does not promise that internal API, so Konva is pinned to
// the exact version the touch tests were run with, and this test fails on any other version until
// someone re-runs viewer-navigation.spec.ts and viewer-roi-integrity.spec.ts on Chromium and
// updates VERIFIED. It runs in Node (no browser), so it also runs where the CDP touch tests skip.
// The source checks below only say that the internal names are still there; what the code does
// with a different shape is tested in konva-drag-fallback.spec.ts, and what a real pinch does in
// both modes in viewer-roi-integrity.spec.ts.
const VERIFIED = "10.4.0";

test("Konva internals used by the pinch handler are present in the installed version", async () => {
  const installed = JSON.parse(readFileSync("node_modules/konva/package.json", "utf8")).version as string;
  expect(installed, "Konva was upgraded: re-run the touch tests (viewer-navigation, viewer-roi-integrity), then update VERIFIED").toBe(VERIFIED);
  // Exact pin, not a range: an install can never bring a Konva the touch tests did not run with.
  expect(JSON.parse(readFileSync("package.json", "utf8")).dependencies.konva).toBe(VERIFIED);
  expect(JSON.parse(readFileSync("package-lock.json", "utf8")).packages[""].dependencies.konva).toBe(VERIFIED);
  const source = readFileSync("node_modules/konva/lib/DragAndDrop.js", "utf8");
  // The map, the two states the handler distinguishes, and the 3 px start rule that makes 'ready' exist.
  expect(source).toContain("_dragElements: new Map()");
  expect(source).toContain("elem.dragStatus !== 'dragging'");
  expect(source).toContain("node.dragDistance()");
  const node = readFileSync("node_modules/konva/lib/Node.js", "utf8");
  expect(node).toMatch(/dragStatus: 'ready'/);
});
