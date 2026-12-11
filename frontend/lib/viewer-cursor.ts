/**
 * The pointer shown over the document, from the one state that decides what a press does.
 *
 * Drawing uses its own crosshair. The system one (Windows IDC_CROSS) has no colour of its own: it
 * inverts the pixels under it, so it turns white over dark content and fades out over mid-grey.
 * This one is black with a white outline, readable on both; its hotspot is the centre, and
 * "crosshair" stays as the fallback.
 */
const MARK = "M16 2v10M16 20v10M2 16h10M20 16h10M16 16h.01";
const CROSSHAIR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none"><path d="${MARK}" stroke="#fff" stroke-width="5" stroke-linecap="round"/><path d="${MARK}" stroke="#000" stroke-width="2" stroke-linecap="round"/></svg>`;
export const CROSSHAIR = `url("data:image/svg+xml,${encodeURIComponent(CROSSHAIR_SVG)}") 16 16, crosshair`;

export function viewerCursor(state: { drawing: boolean; panning: boolean; panTool: boolean }): string {
  if (state.drawing) return CROSSHAIR;
  if (state.panning) return "grabbing";
  return state.panTool ? "grab" : "default";
}
