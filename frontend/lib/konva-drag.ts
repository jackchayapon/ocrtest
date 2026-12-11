import type Konva from "konva";
import { DD } from "konva/lib/DragAndDrop";

/**
 * Cancelling the drags of a stage when a pinch (or a cancelled touch) takes over.
 *
 * Konva has no public call that lists the drags that are armed but not started (finger down, not
 * yet moved `dragDistance` px). Its internal `DD._dragElements` map holds them, so the "internal"
 * mode reads that map: it touches only the nodes that really have a drag.
 *
 * The map is not a promised API. Before it is used, its shape is checked (a Map whose entries
 * have a node with `getStage`/`stopDrag` and a string `dragStatus`). If the shape is different,
 * or reading it throws, the "public" mode runs instead. It uses public calls only and is as safe:
 * a running drag is stopped with the cancel flag, and every other draggable candidate has its
 * `draggable` switched off and on, which is Konva's own documented way to drop an armed drag.
 * The mode used is written to the stage container (`data-drag-cancel`) and a fallback is reported
 * once with `console.warn`, so an incompatible Konva version is visible in tests and diagnostics
 * instead of silently changing what a pinch does. Konva is pinned to an exact version
 * (package.json) and tests/konva-internals.spec.ts fails on any other.
 *
 * `window.__ocrlabDragCancel = "public"` forces the public mode (diagnostics and tests).
 */
type DragElement = { node: Konva.Node; dragStatus: string };
export type DragCancelMode = "internal" | "public";

let warned = false;

function internalElements(): Map<number, DragElement> | null {
  const elements = (DD as unknown as { _dragElements?: unknown })._dragElements;
  if (!(elements instanceof Map)) return null;
  for (const elem of elements.values()) {
    const entry = elem as Partial<DragElement> | null;
    if (!entry || typeof entry.dragStatus !== "string" || !entry.node
      || typeof entry.node.getStage !== "function" || typeof entry.node.stopDrag !== "function") return null;
  }
  return elements as Map<number, DragElement>;
}

/** True when the installed Konva exposes armed drags in the shape the internal mode reads. */
export function armedDragsSupported(): boolean {
  return internalElements() !== null;
}

function forced(): boolean {
  return typeof window !== "undefined" && (window as unknown as { __ocrlabDragCancel?: string }).__ocrlabDragCancel === "public";
}

function cancelInternal(stage: Konva.Stage, cancelFlag: string, elements: Map<number, DragElement>): number {
  let count = 0;
  // Snapshot: stopDrag() and delete() change the map.
  for (const [key, elem] of [...elements]) {
    if (elem.node.getStage() !== stage) continue;
    if (elem.dragStatus === "dragging") { elem.node.setAttr(cancelFlag, true); elem.node.stopDrag(); count++; }
    else if (elem.dragStatus === "ready") { elements.delete(key); count++; }
  }
  return count;
}

function cancelPublic(stage: Konva.Stage, cancelFlag: string, selector: string): number {
  let count = 0;
  stage.find(selector).forEach((node) => {
    if (node.isDragging()) { node.setAttr(cancelFlag, true); node.stopDrag(); count++; }
    else if (node.draggable()) {
      // Drops a drag that is armed but not started; a node without one is unchanged.
      node.draggable(false);
      node.draggable(true);
    }
  });
  return count;
}

/**
 * Cancels every drag of `stage`: a running drag gets `cancelFlag` and is stopped (its dragend
 * handler then restores the saved geometry); an armed drag is dropped before it can start.
 * `selector` names the nodes whose drags the caller owns (used by the public mode).
 * Returns how many drags were cancelled (running, and in internal mode also armed ones).
 */
export function cancelStageDrags(stage: Konva.Stage | null, cancelFlag: string, selector: string): number {
  if (!stage) return 0;
  let mode: DragCancelMode = "public", count = 0, reason = "forced by window.__ocrlabDragCancel";
  const elements = forced() ? null : internalElements();
  if (elements) {
    try {
      count = cancelInternal(stage, cancelFlag, elements);
      mode = "internal";
    } catch (error) {
      reason = `reading Konva's drag map failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  } else if (!forced()) reason = "Konva's drag map does not have the expected shape";
  if (mode === "public") {
    // Also after a failed internal pass: stopping and re-arming twice is harmless.
    count += cancelPublic(stage, cancelFlag, selector);
    if (!warned && !forced()) {
      warned = true;
      console.warn(`[OCRLab] drag cancellation is using public Konva calls only (${reason}). Check the Konva version against tests/konva-internals.spec.ts.`);
    }
  }
  stage.container().dataset.dragCancel = mode;
  return count;
}
