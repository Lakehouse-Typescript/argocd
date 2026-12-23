/** Tables of text in aligned columns. */
import { runeCount } from '../gotemplate/text.ts';

/** Widths of the columns of {@link alignColumns}. */
export interface TableOptions {
  /** Shortest width of a column. */
  readonly minWidth?: number;
  /** Spaces between columns; 2 by default. */
  readonly padding?: number;
}

/**
 * Aligns columns like Go's `text/tabwriter`. Every cell that ends with a tab belongs to a column, and a column goes on
 * for as long as the lines below have a cell there.
 */
export function alignColumns(text: string, { minWidth = 0, padding = 2 }: TableOptions = {}): string {
  const rows = text.split('\n').map((line) => line.split('\t'));

  /** Pads the cells of one column in some rows, and then the columns to its right. */
  const align = (start: number, end: number, column: number): void => {
    for (let first = start; first < end; first++) {
      let last = first;
      while (last < end && column < (rows[last]?.length ?? 0) - 1) last++;
      if (last === first) continue;
      const block = rows.slice(first, last);
      const width = Math.max(minWidth, ...block.map((row) => runeCount(row[column] ?? '') + padding));
      align(first, last, column + 1);
      for (const row of block) {
        const cell = row[column] ?? '';
        row[column] = cell + ' '.repeat(width - runeCount(cell));
      }
      first = last - 1;
    }
  };
  align(0, rows.length, 0);
  return rows.map((row) => row.join('')).join('\n');
}
