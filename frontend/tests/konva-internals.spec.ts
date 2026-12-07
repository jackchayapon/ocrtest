import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

// The viewer's pinch handling (lib/konva-drag.ts) reads Konva's internal drag map to drop a drag
// that is armed but not started. Konva does not promise that internal API. This test runs in
// Node (no browser), so it also runs where the CDP touch tests skip (Firefox). It fails on a Konva
// upgrade until someone re-runs the touch tests in viewer-navigation.spec.ts and updates VERIFIED.
const VERIFIED = /^10\.4\./; // the Konva version the pinch fix (ab75e68) was verified with

test("Konva internals used by the pinch handler are present in the installed version", async () => {
  const installed = JSON.parse(readFileSync("node_modules/konva/package.json", "utf8")).version as string;
  expect(installed, "Konva was upgraded: re-run the touch tests in viewer-navigation.spec.ts, then update VERIFIED").toMatch(VERIFIED);
  const source = readFileSync("node_modules/konva/lib/DragAndDrop.js", "utf8");
  // The map, the two states the handler distinguishes, and the 3 px start rule that makes 'ready' exist.
  expect(source).toContain("_dragElements: new Map()");
  expect(source).toContain("elem.dragStatus !== 'dragging'");
  expect(source).toContain("node.dragDistance()");
  const node = readFileSync("node_modules/konva/lib/Node.js", "utf8");
  expect(node).toMatch(/dragStatus: 'ready'/);
});
