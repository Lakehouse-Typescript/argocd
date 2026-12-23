/** Compares two texts line by line. */

/** One line of a comparison, with its numbers in both texts. */
export interface DiffLine {
  readonly type: 'same' | 'removed' | 'added';
  readonly text: string;
  readonly before: number | undefined;
  readonly after: number | undefined;
}

/** Work for texts with more differences than this is not worth it: they are shown as replaced. */
const MAX_DIFFERENCES = 2000;

const linesOf = (text: string): string[] => {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

/** The shortest way to turn one text into another, with the algorithm of Myers. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const result: DiffLine[] = [];
  const same = (i: number, j: number): void => {
    result.push({ type: 'same', text: a[i] ?? '', before: i + 1, after: j + 1 });
  };
  for (let i = 0; i < start; i++) same(i, i);
  const steps = editScript(a.slice(start, a.length - end), b.slice(start, b.length - end));
  let i = start;
  let j = start;
  for (const step of steps) {
    if (step === 'same') same(i++, j++);
    else if (step === 'removed') {
      result.push({ type: 'removed', text: a[i] ?? '', before: ++i, after: undefined });
    } else result.push({ type: 'added', text: b[j] ?? '', before: undefined, after: ++j });
  }
  for (; i < a.length; i++, j++) same(i, j);
  return result;
}

/** What to do with each line, from the first to the last. */
function editScript(a: readonly string[], b: readonly string[]): DiffLine['type'][] {
  const replaced = (): DiffLine['type'][] => [
    ...a.map(() => 'removed' as const),
    ...b.map(() => 'added' as const),
  ];
  if (a.length === 0 || b.length === 0) return replaced();
  const limit = Math.min(a.length + b.length, MAX_DIFFERENCES);
  // furthest[k + limit + 1] is how far one gets in `a` on diagonal k. A copy for each step leads the way back.
  const furthest = new Int32Array(2 * limit + 3);
  const history: Int32Array[] = [];
  const at = (steps: Int32Array, k: number): number => steps[k + limit + 1] ?? 0;
  for (let d = 0; d <= limit; d++) {
    // Only the diagonals that this step can read are kept: the memory stays quadratic in d, not in the limit.
    history.push(furthest.slice(limit + 1 - d - 1, limit + 1 + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const isDown = k === -d || (k !== d && at(furthest, k - 1) < at(furthest, k + 1));
      let x = isDown ? at(furthest, k + 1) : at(furthest, k - 1) + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      furthest[k + limit + 1] = x;
      if (x >= a.length && x - k >= b.length) return trace(history, a.length, b.length);
    }
  }
  return replaced();
}

function trace(history: readonly Int32Array[], endX: number, endY: number): DiffLine['type'][] {
  const steps: DiffLine['type'][] = [];
  let x = endX;
  let y = endY;
  for (let d = history.length - 1; d >= 0; d--) {
    const furthest = history[d];
    const at = (k: number): number => furthest?.[k + d + 1] ?? 0;
    const k = x - y;
    const isDown = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const previousK = isDown ? k + 1 : k - 1;
    const previousX = d === 0 ? 0 : at(previousK);
    const previousY = d === 0 ? 0 : previousX - previousK;
    while (x > previousX && y > previousY) {
      steps.push('same');
      x--;
      y--;
    }
    if (d > 0) steps.push(isDown ? 'added' : 'removed');
    x = previousX;
    y = previousY;
  }
  return steps.reverse();
}

/** Lines that are shown together, or the number of equal lines that are left out between them. */
export type DiffSection =
  | { readonly type: 'lines'; readonly lines: readonly DiffLine[] }
  | { readonly type: 'gap'; readonly lines: readonly DiffLine[] };

/** Splits a comparison into changes with some equal lines around them, and gaps. */
export function toSections(lines: readonly DiffLine[], context = 3): DiffSection[] {
  const isShown = new Uint8Array(lines.length);
  lines.forEach(({ type }, index) => {
    if (type !== 'same') isShown.fill(1, Math.max(0, index - context), index + context + 1);
  });
  const sections: DiffSection[] = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    while (end < lines.length && isShown[end] === isShown[start]) end++;
    // Leaving out one or two lines saves no space: the note takes a line itself.
    const isGap = isShown[start] === 0 && end - start > 2;
    const part = lines.slice(start, end);
    const previous = sections.at(-1);
    if (!isGap && previous?.type === 'lines')
      sections[sections.length - 1] = { type: 'lines', lines: [...previous.lines, ...part] };
    else sections.push({ type: isGap ? 'gap' : 'lines', lines: part });
    start = end;
  }
  return sections;
}

/** One row of a comparison side by side. */
export interface DiffRow {
  readonly left: DiffLine | undefined;
  readonly right: DiffLine | undefined;
}

/** Puts removed lines next to the added lines that replace them. */
export function toRows(lines: readonly DiffLine[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let removed: DiffLine[] = [];
  let added: DiffLine[] = [];
  const flush = (): void => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++)
      rows.push({ left: removed[i], right: added[i] });
    removed = [];
    added = [];
  };
  for (const line of lines) {
    if (line.type === 'removed') {
      if (added.length > 0) flush();
      removed.push(line);
    } else if (line.type === 'added') added.push(line);
    else {
      flush();
      rows.push({ left: line, right: line });
    }
  }
  flush();
  return rows;
}

/** The part of a line that differs from the line it replaces: what is before, inside and after the change. */
export type MarkedText = readonly [before: string, changed: string, after: string];

/** Finds what differs between two lines. Undefined when they have too little in common for a mark to help. */
export function markChange(before: string, after: string): readonly [MarkedText, MarkedText] | undefined {
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) start++;
  let end = 0;
  while (end < shortest - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const common = before.slice(0, start).trim().length + end;
  if (common < 3) return undefined;
  const split = (text: string): MarkedText => [
    text.slice(0, start),
    text.slice(start, text.length - end),
    text.slice(text.length - end),
  ];
  return [split(before), split(after)];
}

/** How many lines were added and removed. */
export function countChanges(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const { type } of lines) {
    if (type === 'added') added++;
    else if (type === 'removed') removed++;
  }
  return { added, removed };
}
