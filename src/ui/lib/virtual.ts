/** Which part of a long list has to exist, when all rows have the same height. */

/** A range of rows and the space that the others take. */
export interface VisibleRange {
  readonly start: number;
  readonly end: number;
  readonly before: number;
  readonly after: number;
}

const OVERSCAN = 8;

/** A size for a style. Preact adds no unit to numbers. */
export const px = (size: number): string => `${size}px`;

/**
 * The rows to render.
 *
 * @param offset how far the top of the list is above the top of the window
 */
export function visibleRange(
  count: number,
  rowHeight: number,
  offset: number,
  windowHeight: number,
): VisibleRange {
  const first = Math.floor(offset / rowHeight) - OVERSCAN;
  const last = Math.ceil((offset + windowHeight) / rowHeight) + OVERSCAN;
  const start = Math.min(Math.max(0, first), count);
  const end = Math.min(Math.max(start, last), count);
  return { start, end, before: start * rowHeight, after: (count - end) * rowHeight };
}
