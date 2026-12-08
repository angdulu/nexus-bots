// Pure geometry for dragging a bot row to a new place in the sidebar list. No React here, so
// tests can load it directly.

/** A row's box inside the list, from `onLayout`. */
export type RowFrame = { y: number; height: number };

/** Keeps the dragged row inside the list: its top no higher than the first row's top, its bottom no lower than the last row's bottom. */
export function clampDragOffset(frames: readonly RowFrame[], from: number, dy: number): number {
  const dragged = frames[from];
  const first = frames[0];
  const last = frames[frames.length - 1];
  if (!dragged || !first || !last) return 0;
  const min = first.y - dragged.y;
  const max = last.y + last.height - (dragged.y + dragged.height);
  return Math.min(max, Math.max(min, dy));
}

/**
 * Where the dragged row lands: past every row whose centre its own centre has crossed, like a
 * vertical sortable list (dnd-kit's closestCenter on Paseo's workspace rows).
 */
export function dropIndex(frames: readonly RowFrame[], from: number, dy: number): number {
  const dragged = frames[from];
  if (!dragged) return from;
  const center = dragged.y + dragged.height / 2 + dy;
  const centerOf = (frame: RowFrame) => frame.y + frame.height / 2;
  let to = from;
  for (let i = from + 1; i < frames.length; i += 1) {
    if (centerOf(frames[i]) < center) to = i;
  }
  for (let i = from - 1; i >= 0; i -= 1) {
    if (centerOf(frames[i]) > center) to = i;
  }
  return to;
}

/** How far a non-dragged row slides to open the gap at `to`: one pitch (row + gap) up or down. */
export function rowShift(index: number, from: number, to: number, pitch: number): number {
  if (index === from) return 0;
  if (from < to && index > from && index <= to) return -pitch;
  if (to < from && index >= to && index < from) return pitch;
  return 0;
}

/** `ids` with the item at `from` moved to `to`. */
export function moveId(ids: readonly string[], from: number, to: number): string[] {
  const next = [...ids];
  if (from < 0 || from >= next.length || to < 0 || to >= next.length) return next;
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
