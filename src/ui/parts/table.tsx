/** Tables. On phones every row becomes a small card. */
import type { ComponentChildren } from 'preact';
import { px } from '../lib/virtual.ts';
import { useVisibleRange } from './virtual-list.tsx';

/** One column of a {@link Table}. */
export interface Column<T> {
  /** Names the column for the style sheet and for people who hear the table. */
  readonly id: string;
  readonly label: ComponentChildren;
  readonly render: (row: T) => ComponentChildren;
  /** Hides the label from sight, for columns of buttons. */
  readonly isUnlabelled?: boolean;
  /** `wide` columns disappear when there is little room, `main` stands on top of the card on phones. */
  readonly role?: 'main' | 'wide' | 'actions' | 'choice';
}

/** Rows below each other. With a fixed height only the visible ones exist, so that there may be thousands. */
export function Table<T>({
  label,
  name,
  columns,
  rows,
  keyOf,
  rowHeight,
  isMarked,
}: {
  label: string;
  /** Class for the widths of the columns. */
  name: string;
  columns: readonly Column<T>[];
  rows: readonly T[];
  keyOf: (row: T) => string;
  rowHeight?: number;
  isMarked?: (row: T) => boolean;
}) {
  const { ref, range } = useVisibleRange<HTMLTableSectionElement>(rows.length, rowHeight ?? 0);
  const shown = rowHeight === undefined ? rows : rows.slice(range.start, range.end);
  return (
    <table class={`table table-${name}`} aria-label={label} aria-rowcount={rows.length + 1}>
      <thead>
        <tr>
          {columns.map(({ id, label: text, isUnlabelled, role = 'plain' }) => (
            <th key={id} scope="col" class={`column-${id} column-role-${role}`}>
              {isUnlabelled ? <span class="hidden">{text}</span> : text}
            </th>
          ))}
        </tr>
      </thead>
      <tbody ref={ref}>
        {rowHeight !== undefined && <Space height={range.before} />}
        {shown.map((row, index) => (
          <tr
            key={keyOf(row)}
            class={isMarked?.(row) ? 'is-marked' : undefined}
            {...(rowHeight === undefined
              ? {}
              : { 'aria-rowindex': range.start + index + 2, style: { height: px(rowHeight) } })}
          >
            {columns.map(({ id, label: text, render, role = 'plain' }) => {
              const content = render(row);
              return (
                <td
                  key={id}
                  class={`column-${id} column-role-${role}`}
                  data-label={
                    content !== undefined && content !== '' && typeof text === 'string' ? text : undefined
                  }
                >
                  {content}
                </td>
              );
            })}
          </tr>
        ))}
        {rowHeight !== undefined && <Space height={range.after} />}
      </tbody>
    </table>
  );
}

const Space = ({ height }: { height: number }) => <tr class="table-space" style={{ height: px(height) }} />;
