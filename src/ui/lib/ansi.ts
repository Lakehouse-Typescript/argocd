/** Escape sequences of terminals that set colours. */

/** How a text looks. Colours are numbers of the palette with 256 entries, or `#rrggbb`. */
export interface TextStyle {
  readonly color?: number | string;
  readonly background?: number | string;
  readonly isBold?: boolean;
  readonly isDim?: boolean;
  readonly isItalic?: boolean;
  readonly isUnderlined?: boolean;
  readonly isInverse?: boolean;
}

export const PLAIN: TextStyle = {};

/** A piece of text with one style. */
export interface StyledText {
  readonly text: string;
  readonly style: TextStyle;
}

const hex = (value: number): string =>
  Math.min(255, value || 0)
    .toString(16)
    .padStart(2, '0');

/** Applies the numbers of one `ESC [ … m` sequence. Unknown numbers are ignored. */
export function applyStyle(style: TextStyle, codes: readonly number[]): TextStyle {
  let result: { -readonly [K in keyof TextStyle]: TextStyle[K] } = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i] ?? 0;
    if (code === 0) result = {};
    else if (code === 1) result.isBold = true;
    else if (code === 2) result.isDim = true;
    else if (code === 3) result.isItalic = true;
    else if (code === 4) result.isUnderlined = true;
    else if (code === 7) result.isInverse = true;
    else if (code === 22) {
      delete result.isBold;
      delete result.isDim;
    } else if (code === 23) delete result.isItalic;
    else if (code === 24) delete result.isUnderlined;
    else if (code === 27) delete result.isInverse;
    else if (code === 39) delete result.color;
    else if (code === 49) delete result.background;
    else if (code >= 30 && code <= 37) result.color = code - 30;
    else if (code >= 40 && code <= 47) result.background = code - 40;
    else if (code >= 90 && code <= 97) result.color = code - 82;
    else if (code >= 100 && code <= 107) result.background = code - 92;
    else if (code === 38 || code === 48) {
      const isIndexed = codes[i + 1] === 5;
      const color = isIndexed
        ? Math.min(255, codes[i + 2] ?? 0)
        : `#${hex(codes[i + 2] ?? 0)}${hex(codes[i + 3] ?? 0)}${hex(codes[i + 4] ?? 0)}`;
      result[code === 38 ? 'color' : 'background'] = color;
      i += isIndexed ? 2 : 4;
    }
  }
  return result;
}

// Sequences with parameters, sequences that set titles, and the short ones. Then all other control characters.
const SEQUENCE =
  /\x1b(?:\[([0-9;:?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[()*+][0-9A-Za-z]|[@-Z\\^_=>78])|[\x00-\x08\x0b-\x1f\x7f]/g;

/** Splits a line of a log by its colours and drops everything else that is not text. */
export function parseAnsi(line: string): StyledText[] {
  if (!/[\x00-\x08\x0b-\x1f\x7f]/.test(line)) return line === '' ? [] : [{ text: line, style: PLAIN }];
  const parts: StyledText[] = [];
  let style = PLAIN;
  let start = 0;
  const push = (end: number): void => {
    if (end > start) parts.push({ text: line.slice(start, end), style });
  };
  for (const match of line.matchAll(SEQUENCE)) {
    push(match.index);
    if (match[2] === 'm') style = applyStyle(style, (match[1] ?? '').split(/[;:]/).map(Number));
    start = match.index + match[0].length;
  }
  push(line.length);
  return parts;
}

/** The text of a line without escape sequences. */
export const stripAnsi = (line: string): string =>
  parseAnsi(line)
    .map(({ text }) => text)
    .join('');

/** The colour of the palette with 256 entries as `#rrggbb`. The first 16 are left to the theme. */
export function paletteColor(index: number): string {
  if (index >= 232) return `#${hex(8 + (index - 232) * 10).repeat(3)}`;
  const level = (value: number): number => (value === 0 ? 0 : 55 + value * 40);
  const cube = index - 16;
  return `#${hex(level(Math.floor(cube / 36)))}${hex(level(Math.floor(cube / 6) % 6))}${hex(level(cube % 6))}`;
}
