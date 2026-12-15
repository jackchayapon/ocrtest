import { BASE_PATH } from "@/lib/base-path";

/**
 * The pointer shown over the document, from the one state that decides what a press does.
 *
 * Drawing uses its own crosshair. The system one (Windows IDC_CROSS) has no colour of its own: it
 * inverts the pixels under it, so it turns white over dark content and fades out over mid-grey.
 * This one is black with a white outline, readable on both; its hotspot is the centre, and
 * "crosshair" stays as the fallback.
 */
export const CROSSHAIR = `url("${BASE_PATH}/cursors/draw-crosshair.png") 16 16, crosshair`;

export function viewerCursor(state: { drawing: boolean; panning: boolean; panTool: boolean }): string {
  if (state.drawing) return CROSSHAIR;
  if (state.panning) return "grabbing";
  return state.panTool ? "grab" : "default";
}
