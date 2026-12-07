import { expect, test } from "@playwright/test";
import { DD } from "konva/lib/DragAndDrop";
import { armedDragsSupported, cancelStageDrags } from "../lib/konva-drag";

// VWR-2: lib/konva-drag.ts reads Konva's internal drag map only after checking its shape, and
// otherwise cancels through public calls that are as safe. These tests run in Node (every engine,
// no browser) with the real Konva drag module and recording stand-ins for the stage and its nodes,
// and replace the internal map with the shapes an incompatible Konva version could have.
// What a real pinch does in each mode is covered in viewer-roi-integrity.spec.ts.
type Call = string;
const FLAG = "ocrlabEditCancelled";

function fakeNode(stage: object, status: "dragging" | "ready" | "none", calls: Call[], name: string) {
  const attrs: Record<string, unknown> = { draggable: true };
  let dragStatus = status;
  return {
    getStage: () => stage,
    isDragging: () => dragStatus === "dragging",
    stopDrag: () => { calls.push(`${name}.stopDrag`); dragStatus = "none"; },
    setAttr: (key: string, value: unknown) => { attrs[key] = value; },
    getAttr: (key: string) => attrs[key],
    draggable: (value?: boolean) => {
      if (value === undefined) return attrs.draggable;
      attrs.draggable = value;
      calls.push(`${name}.draggable(${value})`);
      if (!value && dragStatus === "ready") dragStatus = "none"; // what Konva's own _dragChange does
      return undefined;
    },
    status: () => dragStatus,
  };
}

function fakeStage() {
  const calls: Call[] = [], dataset: Record<string, string> = {};
  const stage = { find: () => nodes, container: () => ({ dataset }) };
  const nodes = [fakeNode(stage, "dragging", calls, "dragged"), fakeNode(stage, "ready", calls, "armed"), fakeNode(stage, "none", calls, "idle")];
  return { stage, nodes, calls, dataset };
}

type Internals = { _dragElements: unknown };
const internals = DD as unknown as Internals;
let original: unknown;
// One worker, in order: the module warns once per page load, and the last test counts the
// warnings of the whole file.
test.describe.configure({ mode: "serial" });
const warnings: string[] = [];
const realWarn = console.warn;
test.beforeEach(() => { original = internals._dragElements; console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); }; });
test.afterEach(() => { internals._dragElements = original; console.warn = realWarn; });

const asMap = (nodes: ReturnType<typeof fakeNode>[], shape: (n: ReturnType<typeof fakeNode>) => unknown) =>
  new Map(nodes.filter((n) => n.status() !== "none").map((n, i) => [i + 1, shape(n)]));
const cancel = (stage: object) => cancelStageDrags(stage as never, FLAG, ".test-region");

test("the installed Konva has the drag map the internal mode reads", () => {
  expect(internals._dragElements).toBeInstanceOf(Map);
  expect(armedDragsSupported()).toBe(true);
});

test("internal mode: a running drag is stopped with the cancel flag, an armed drag is removed, nothing else is touched", () => {
  const { stage, nodes, calls, dataset } = fakeStage();
  const elsewhere = fakeNode({}, "ready", calls, "other-stage");
  const map = asMap([...nodes, elsewhere], (n) => ({ node: n, dragStatus: n.status() }));
  internals._dragElements = map;
  expect(cancel(stage)).toBe(2);
  expect(calls).toEqual(["dragged.stopDrag"]);
  expect(nodes[0].getAttr(FLAG)).toBe(true);
  expect(nodes[1].getAttr(FLAG)).toBeUndefined();
  expect([...map.values()].map((e) => (e as { node: unknown }).node)).toEqual([nodes[0], elsewhere]); // armed entry of this stage removed only
  expect(dataset.dragCancel).toBe("internal");
  expect(warnings).toEqual([]);
});

const INCOMPATIBLE: [string, (nodes: ReturnType<typeof fakeNode>[]) => unknown][] = [
  ["the map is gone", () => undefined],
  ["the map became an array", (nodes) => nodes.map((n) => ({ node: n, dragStatus: n.status() }))],
  ["the entries were renamed", (nodes) => asMap(nodes, (n) => ({ target: n, state: n.status() }))],
  ["the status is no longer a string", (nodes) => asMap(nodes, (n) => ({ node: n, dragStatus: n.status() === "dragging" ? 2 : 1 }))],
  ["the entry's node is not a node", (nodes) => asMap(nodes, (n) => ({ node: { id: 1 }, dragStatus: n.status() }))],
];
for (const [name, shape] of INCOMPATIBLE) test(`incompatible Konva (${name}): public calls cancel the running and the armed drag, and say so`, () => {
  const { stage, nodes, calls, dataset } = fakeStage();
  internals._dragElements = shape(nodes);
  expect(armedDragsSupported()).toBe(false);
  expect(() => cancel(stage)).not.toThrow();
  // Running drag: flagged and stopped (its dragend restores the saved ROI). Armed drag and idle
  // box: draggable off and on, which drops an armed drag and leaves an idle box as it was.
  expect(calls).toEqual(["dragged.stopDrag", "armed.draggable(false)", "armed.draggable(true)", "idle.draggable(false)", "idle.draggable(true)"]);
  expect(nodes[0].getAttr(FLAG)).toBe(true);
  expect(nodes.map((n) => n.status())).toEqual(["none", "none", "none"]);
  expect(nodes.every((n) => n.draggable() === true)).toBe(true);
  expect(dataset.dragCancel).toBe("public");
});

test("a map that throws while it is read ends in the public mode, not in an exception", () => {
  const { stage, nodes, calls, dataset } = fakeStage();
  const hostile = { getStage: () => { throw new Error("changed"); }, stopDrag: () => undefined };
  internals._dragElements = new Map([[1, { node: hostile, dragStatus: "dragging" }]]);
  expect(armedDragsSupported()).toBe(true); // the shape looks right; the failure is at use
  expect(() => cancel(stage)).not.toThrow();
  expect(calls.slice(0, 1)).toEqual(["dragged.stopDrag"]);
  expect(nodes[0].getAttr(FLAG)).toBe(true);
  expect(dataset.dragCancel).toBe("public");
});

test("the fallback was reported exactly once in this file, with the reason", () => {
  // Six fallback passes above (five incompatible shapes and the throwing map), and one more here.
  internals._dragElements = "not a map";
  cancel(fakeStage().stage);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("[OCRLab] drag cancellation is using public Konva calls only (Konva's drag map does not have the expected shape)");
  expect(warnings[0]).toContain("tests/konva-internals.spec.ts");
});
