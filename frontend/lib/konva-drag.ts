import type Konva from "konva";
import { DD } from "konva/lib/DragAndDrop";

/**
 * Konva has no public API to drop a drag that is armed but not started (finger down, not yet
 * moved `dragDistance` px). Its internal `DD._dragElements` map holds those, so a pinch reads it.
 * This shape is checked by tests/konva-internals.spec.ts on every engine. If a Konva upgrade
 * changes it, `armedDragsSupported()` is false and the pinch falls back to the public API
 * (cancel running drags only), so nothing throws.
 */
type DragElement = { node: Konva.Node; dragStatus: string };

export function armedDragsSupported(): boolean {
  const elements = (DD as unknown as { _dragElements?: unknown })._dragElements;
  return elements instanceof Map;
}

/**
 * Cancels every drag of `stage`: a running drag gets `cancelFlag` and is stopped (its dragend
 * handler then restores the saved geometry); an armed drag is dropped before it can start.
 * Returns how many drags were cancelled or dropped.
 */
export function cancelStageDrags(stage: Konva.Stage | null, cancelFlag: string, fallbackSelector: string): number {
  if (!stage) return 0;
  let count = 0;
  if (armedDragsSupported()) {
    const elements = (DD as unknown as { _dragElements: Map<number, DragElement> })._dragElements;
    elements.forEach((elem, key) => {
      if (elem.node.getStage() !== stage) return;
      if (elem.dragStatus === "dragging") { elem.node.setAttr(cancelFlag, true); elem.node.stopDrag(); count++; }
      else if (elem.dragStatus === "ready") { elements.delete(key); count++; }
    });
    return count;
  }
  stage.find(fallbackSelector).forEach((node) => {
    if (node.isDragging()) { node.setAttr(cancelFlag, true); node.stopDrag(); count++; }
  });
  return count;
}
