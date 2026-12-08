// Pure geometry for dragging a bot row to a new place in the sidebar list. No React here, so
// tests can load it directly.

/** A row's box inside the list, from `onLayout`. */
export type RowFrame = { y: number; height: number };

/**
 * Computes resting row frames in display order from each row's measured height and `gap`.
 * `onLayout` on web (ResizeObserver) does not fire when rows reorder without resizing, so
 * positions are derived from the current `ids` order rather than cached `y` coordinates.
 */
export function buildRowFrames(
  ids: readonly string[],
  heights: ReadonlyMap<string, number>,
  gap: number,
): RowFrame[] | null {
  const frames: RowFrame[] = [];
  let y = 0;
  for (const id of ids) {
    const height = heights.get(id);
    if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return null;
    frames.push({ y, height });
    y += height + gap;
  }
  return frames;
}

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
 * Where the dragged row lands: the slot whose resting centre is closest to the dragged row's
 * centre, which is dnd-kit's `closestCenter` on Paseo's workspace rows. A row swaps with its
 * neighbour once it has travelled more than half a pitch, and the end slots stay reachable under
 * `clampDragOffset` (an earlier "must pass the neighbour's centre" rule could never reach them).
 */
export function dropIndex(frames: readonly RowFrame[], from: number, dy: number): number {
  const dragged = frames[from];
  if (!dragged) return from;
  const center = dragged.y + dragged.height / 2 + dy;
  let best = from;
  let bestDistance = Infinity;
  frames.forEach((frame, index) => {
    const distance = Math.abs(frame.y + frame.height / 2 - center);
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

/**
 * Remaining visual `translateY` offset for the dropped row right after the list reorders from
 * `from` to `to`, so it settles smoothly from the release point with zero jump.
 */
export function settleOffset(frames: readonly RowFrame[], from: number, to: number, dy: number): number {
  const source = frames[from];
  const target = frames[to];
  if (!source || !target) return 0;
  return source.y + dy - target.y;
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
