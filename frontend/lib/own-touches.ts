/**
 * The fingers of a touch event that are on `container`. A touch event lists every finger on the
 * screen; one that rests on another part of the page takes no part in a gesture on the viewer.
 */
export function touchesOn(container: Element | null | undefined, evt: TouchEvent): Touch[] {
  return container ? Array.from(evt.touches).filter((t) => t.target instanceof Node && container.contains(t.target)) : [];
}
