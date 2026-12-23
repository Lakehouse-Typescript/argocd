/**
 * The screen of a terminal: takes what a program writes and keeps the resulting cells.
 *
 * Knows what shells, pagers and editors use of a VT100 and xterm: moving the cursor, erasing, inserting, scroll
 * regions, colours, the second screen and wide characters.
 */
import { applyStyle, PLAIN, type StyledText, type TextStyle } from './ansi.ts';

interface Cell {
  /** The character. Empty for the right half of a wide one. */
  text: string;
  style: TextStyle;
}

type Line = Cell[];

interface Cursor {
  row: number;
  column: number;
  style: TextStyle;
}

const MAX_HISTORY = 2000;
/** Longer sequences are not sent by any program; they are dropped so that they cannot fill the memory. */
const MAX_SEQUENCE = 4096;
const TAB = 8;

const isCombining = (code: number): boolean =>
  (code >= 0x300 && code <= 0x36f) ||
  code === 0x200d ||
  (code >= 0xfe00 && code <= 0xfe0f) ||
  (code >= 0x20d0 && code <= 0x20ff);

const isWide = (code: number): boolean =>
  code >= 0x1100 &&
  (code <= 0x115f ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd));

/** The state of a terminal. {@link write} changes it; the view reads {@link lines} afterwards. */
export class TerminalScreen {
  rows: number;
  columns: number;
  isCursorVisible = true;
  /** Whether arrow keys are to be sent in the form that full screen programs ask for. */
  hasApplicationKeys = false;
  /** Whether pasted text is to be put between marks. */
  hasPasteMarks = false;

  readonly #answer: (text: string) => void;
  #lines: Line[];
  #history: Line[] = [];
  #cursor: Cursor = { row: 0, column: 0, style: PLAIN };
  #saved: Cursor = { row: 0, column: 0, style: PLAIN };
  /** The screen of the shell while a program uses the second one. */
  #first: { lines: Line[]; cursor: Cursor } | undefined;
  #top = 0;
  #bottom: number;
  /** After the last column is written the cursor stays there until the next character comes. */
  #isWrapPending = false;
  #isWrapping = true;
  #isInserting = false;
  #unfinished = '';

  /** @param answer sends what programs ask the terminal for, such as the position of the cursor */
  constructor(rows: number, columns: number, answer: (text: string) => void = () => undefined) {
    this.rows = rows;
    this.columns = columns;
    this.#answer = answer;
    this.#bottom = rows - 1;
    this.#lines = this.#blank(rows);
  }

  /** Where the cursor is, counted from the start of {@link lines}. */
  get cursor(): { row: number; column: number } {
    const { row, column } = this.#cursor;
    return { row: this.#shownHistory().length + row, column: Math.min(column, this.columns - 1) };
  }

  /** All lines, the oldest first, each as pieces with one style. */
  get lines(): StyledText[][] {
    return [...this.#shownHistory(), ...this.#lines].map(piecesOf);
  }

  #shownHistory(): Line[] {
    return this.#first ? [] : this.#history;
  }

  /** Changes the size. Lines that no longer fit move to the history. */
  resize(rows: number, columns: number): void {
    if (rows === this.rows && columns === this.columns) return;
    const fit = (lines: Line[], cursor: Cursor, keepsHistory: boolean): Line[] => {
      const result = [...lines];
      while (result.length > rows) {
        const last = result.at(-1);
        if (cursor.row < result.length - 1 && last?.length === 0) result.pop();
        else {
          const [line] = result.splice(0, 1);
          if (keepsHistory && line) this.#history.push(line);
          cursor.row = Math.max(0, cursor.row - 1);
        }
      }
      while (result.length < rows) result.push([]);
      cursor.column = Math.min(cursor.column, columns - 1);
      return result;
    };
    this.#lines = fit(this.#lines, this.#cursor, !this.#first);
    if (this.#first) this.#first.lines = fit(this.#first.lines, this.#first.cursor, true);
    this.rows = rows;
    this.columns = columns;
    this.#top = 0;
    this.#bottom = rows - 1;
    this.#isWrapPending = false;
  }

  /** Takes output of the program. Sequences may be split between calls. */
  write(output: string): void {
    const text = this.#unfinished + output;
    this.#unfinished = '';
    let i = 0;
    while (i < text.length) {
      const code = text.codePointAt(i) ?? 0;
      if (code === 0x1b) {
        const length = this.#escape(text, i);
        if (length === 0) {
          if (text.length - i < MAX_SEQUENCE) this.#unfinished = text.slice(i);
          return;
        }
        i += length;
        continue;
      }
      const character = String.fromCodePoint(code);
      i += character.length;
      if (code < 0x20 || code === 0x7f) this.#control(code);
      else this.#put(character, code);
    }
  }

  #blank(count: number): Line[] {
    return Array.from({ length: count }, () => []);
  }

  #line(row = this.#cursor.row): Line {
    return this.#lines[row] ?? [];
  }

  #control(code: number): void {
    const cursor = this.#cursor;
    if (code === 0x08) cursor.column = Math.max(0, Math.min(cursor.column, this.columns - 1) - 1);
    else if (code === 0x09)
      cursor.column = Math.min(this.columns - 1, (Math.floor(cursor.column / TAB) + 1) * TAB);
    else if (code === 0x0d) cursor.column = 0;
    else if (code >= 0x0a && code <= 0x0c) this.#lineFeed();
    else return;
    this.#isWrapPending = false;
  }

  #lineFeed(): void {
    if (this.#cursor.row === this.#bottom) this.#scroll(1);
    else if (this.#cursor.row < this.rows - 1) this.#cursor.row++;
  }

  /** Moves the lines of the region up, or down for negative numbers. */
  #scroll(count: number, top = this.#top): void {
    const size = this.#bottom - top + 1;
    const amount = Math.min(Math.abs(count), size);
    if (count > 0) {
      const gone = this.#lines.splice(top, amount);
      this.#lines.splice(this.#bottom - amount + 1, 0, ...this.#blank(amount));
      if (top === 0 && !this.#first) {
        this.#history.push(...gone);
        if (this.#history.length > MAX_HISTORY) this.#history.splice(0, this.#history.length - MAX_HISTORY);
      }
    } else {
      this.#lines.splice(this.#bottom - amount + 1, amount);
      this.#lines.splice(top, 0, ...this.#blank(amount));
    }
  }

  #put(character: string, code: number): void {
    const cursor = this.#cursor;
    if (isCombining(code)) {
      const line = this.#line();
      const last = line[cursor.column - (this.#isWrapPending ? 0 : 1)];
      if (last && last.text.length < 32) last.text += character;
      return;
    }
    const width = isWide(code) ? 2 : 1;
    if (this.#isWrapPending || cursor.column + width > this.columns) {
      if (this.#isWrapping) {
        cursor.column = 0;
        this.#lineFeed();
      } else cursor.column = this.columns - width;
      this.#isWrapPending = false;
    }
    const line = this.#line();
    this.#pad(line, cursor.column);
    const { style } = cursor;
    const cells: Cell[] = [{ text: character, style }];
    if (width === 2) cells.push({ text: '', style });
    line.splice(cursor.column, this.#isInserting ? 0 : width, ...cells);
    line.length = Math.min(line.length, this.columns);
    cursor.column += width;
    if (cursor.column >= this.columns) {
      cursor.column = this.columns - 1;
      this.#isWrapPending = true;
    }
  }

  #pad(line: Line, length: number): void {
    while (line.length < length) line.push({ text: ' ', style: PLAIN });
  }

  /** Handles the sequence at a position and returns its length, or 0 when its end has not arrived yet. */
  #escape(text: string, start: number): number {
    const next = text[start + 1];
    if (next === undefined) return 0;
    if (next === '[') {
      let end = start + 2;
      while (end < text.length && !/[@-~]/.test(text[end] ?? '')) end++;
      const final = text[end];
      if (final === undefined) return 0;
      this.#sequence(text.slice(start + 2, end), final);
      return end - start + 1;
    }
    if (next === ']' || next === 'P' || next === '_' || next === '^') {
      // Titles and other texts for the terminal. Nothing of them is shown.
      for (let end = start + 2; end < text.length; end++) {
        if (text[end] === '\x07') return end - start + 1;
        if (text[end] === '\x1b' && text[end + 1] === '\\') return end - start + 2;
      }
      return 0;
    }
    if ('()*+#%'.includes(next)) return text[start + 2] === undefined ? 0 : 3;
    this.#short(next);
    return 2;
  }

  #short(final: string): void {
    const cursor = this.#cursor;
    if (final === '7') this.#saved = { ...cursor };
    else if (final === '8') this.#restore();
    else if (final === 'D') this.#lineFeed();
    else if (final === 'E') {
      cursor.column = 0;
      this.#lineFeed();
    } else if (final === 'M') {
      if (cursor.row === this.#top) this.#scroll(-1);
      else cursor.row = Math.max(0, cursor.row - 1);
    } else if (final === 'c') this.#reset();
  }

  #reset(): void {
    this.#first = undefined;
    this.#lines = this.#blank(this.rows);
    this.#cursor = { row: 0, column: 0, style: PLAIN };
    this.#top = 0;
    this.#bottom = this.rows - 1;
    this.isCursorVisible = true;
    this.hasApplicationKeys = false;
    this.hasPasteMarks = false;
    this.#isWrapping = true;
    this.#isInserting = false;
    this.#isWrapPending = false;
  }

  #restore(): void {
    this.#cursor = {
      ...this.#saved,
      row: Math.min(this.#saved.row, this.rows - 1),
      column: Math.min(this.#saved.column, this.columns - 1),
    };
  }

  #sequence(parameters: string, final: string): void {
    if (parameters.startsWith('?')) {
      if (final === 'h' || final === 'l')
        for (const mode of parameters.slice(1).split(';')) this.#mode(Number(mode), final === 'h');
      return;
    }
    if (/[<=>]/.test(parameters)) return;
    const numbers = parameters.split(/[;:]/).map((text) => Math.min(9999, Number.parseInt(text, 10) || 0));
    const [first = 0, second = 0] = numbers;
    const count = Math.max(1, first);
    const cursor = this.#cursor;
    const moveTo = (row: number, column: number): void => {
      cursor.row = Math.min(this.rows - 1, Math.max(0, row));
      cursor.column = Math.min(this.columns - 1, Math.max(0, column));
      this.#isWrapPending = false;
    };
    switch (final) {
      case 'm':
        cursor.style = applyStyle(cursor.style, numbers);
        break;
      case 'A':
        moveTo(cursor.row - count, cursor.column);
        break;
      case 'B':
      case 'e':
        moveTo(cursor.row + count, cursor.column);
        break;
      case 'C':
      case 'a':
        moveTo(cursor.row, cursor.column + count);
        break;
      case 'D':
        moveTo(cursor.row, cursor.column - count);
        break;
      case 'E':
        moveTo(cursor.row + count, 0);
        break;
      case 'F':
        moveTo(cursor.row - count, 0);
        break;
      case 'G':
      case '`':
        moveTo(cursor.row, first - 1);
        break;
      case 'd':
        moveTo(first - 1, cursor.column);
        break;
      case 'H':
      case 'f':
        moveTo(first - 1, second - 1);
        break;
      case 'J':
        this.#eraseScreen(first);
        break;
      case 'K':
        this.#eraseLine(first);
        break;
      case 'X':
        this.#blankCells(cursor.column, cursor.column + count);
        break;
      case 'P':
        this.#line().splice(cursor.column, count);
        break;
      case '@': {
        const line = this.#line();
        this.#pad(line, cursor.column);
        const blanks = Array.from({ length: Math.min(count, this.columns) }, () => ({
          text: ' ',
          style: PLAIN,
        }));
        line.splice(cursor.column, 0, ...blanks);
        line.length = Math.min(line.length, this.columns);
        break;
      }
      case 'L':
      case 'M':
        if (cursor.row >= this.#top && cursor.row <= this.#bottom) this.#shiftLines(final, count);
        break;
      case 'S':
        this.#scroll(count);
        break;
      case 'T':
        this.#scroll(-count);
        break;
      case 'r':
        this.#top = Math.min(this.rows - 1, Math.max(0, first - 1));
        this.#bottom = second === 0 ? this.rows - 1 : Math.min(this.rows - 1, second - 1);
        if (this.#top >= this.#bottom) {
          this.#top = 0;
          this.#bottom = this.rows - 1;
        }
        moveTo(0, 0);
        break;
      case 's':
        this.#saved = { ...cursor };
        break;
      case 'u':
        this.#restore();
        break;
      case 'h':
      case 'l':
        if (first === 4) this.#isInserting = final === 'h';
        break;
      case 'n':
        if (first === 5) this.#answer('\x1b[0n');
        if (first === 6) this.#answer(`\x1b[${cursor.row + 1};${cursor.column + 1}R`);
        break;
      case 'c':
        this.#answer('\x1b[?1;2c');
        break;
    }
  }

  /** Inserts or removes lines at the cursor. The lines below move, but not beyond the region. */
  #shiftLines(final: 'L' | 'M', count: number): void {
    const { row } = this.#cursor;
    const amount = Math.min(count, this.#bottom - row + 1);
    if (final === 'L') {
      this.#lines.splice(this.#bottom - amount + 1, amount);
      this.#lines.splice(row, 0, ...this.#blank(amount));
    } else {
      this.#lines.splice(row, amount);
      this.#lines.splice(this.#bottom - amount + 1, 0, ...this.#blank(amount));
    }
    this.#cursor.column = 0;
  }

  #mode(mode: number, isOn: boolean): void {
    if (mode === 1) this.hasApplicationKeys = isOn;
    else if (mode === 7) this.#isWrapping = isOn;
    else if (mode === 25) this.isCursorVisible = isOn;
    else if (mode === 2004) this.hasPasteMarks = isOn;
    else if (mode === 47 || mode === 1047 || mode === 1049) this.#useSecondScreen(isOn);
  }

  #useSecondScreen(isOn: boolean): void {
    if (isOn && !this.#first) {
      this.#first = { lines: this.#lines, cursor: this.#cursor };
      this.#lines = this.#blank(this.rows);
      this.#cursor = { row: 0, column: 0, style: PLAIN };
    } else if (!isOn && this.#first) {
      ({ lines: this.#lines, cursor: this.#cursor } = this.#first);
      this.#first = undefined;
    }
    this.#top = 0;
    this.#bottom = this.rows - 1;
    this.#isWrapPending = false;
  }

  #eraseScreen(mode: number): void {
    const { row } = this.#cursor;
    if (mode === 0) this.#eraseLine(0);
    if (mode === 1) this.#eraseLine(1);
    this.#lines = this.#lines.map((line, index) => {
      const isErased = mode >= 2 || (mode === 0 ? index > row : index < row);
      return isErased ? [] : line;
    });
    if (mode === 3) this.#history = [];
  }

  #eraseLine(mode: number): void {
    const { column } = this.#cursor;
    if (mode === 0) this.#blankCells(column, this.columns);
    else if (mode === 1) this.#blankCells(0, column + 1);
    else this.#blankCells(0, this.columns);
  }

  /** Overwrites cells with spaces that keep the background, as programs draw bars that way. */
  #blankCells(from: number, to: number): void {
    const line = this.#line();
    const { background } = this.#cursor.style;
    const style = background === undefined ? PLAIN : { background };
    if (background === undefined && to >= line.length) {
      line.length = Math.min(line.length, from);
      return;
    }
    this.#pad(line, from);
    for (let i = from; i < Math.min(to, this.columns); i++) line[i] = { text: ' ', style };
  }
}

function piecesOf(line: Line): StyledText[] {
  const pieces: { text: string; style: TextStyle }[] = [];
  for (const { text, style } of line) {
    const last = pieces.at(-1);
    if (last && last.style === style) last.text += text;
    else pieces.push({ text, style });
  }
  return pieces;
}

/** What {@link keySequence} reads of a keyboard event. */
export interface KeyPress {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}

const KEYS: Readonly<Record<string, string>> = {
  Enter: '\r',
  Backspace: '\x7f',
  Tab: '\t',
  Escape: '\x1b',
  Delete: '\x1b[3~',
  Insert: '\x1b[2~',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  F1: '\x1bOP',
  F2: '\x1bOQ',
  F3: '\x1bOR',
  F4: '\x1bOS',
  F5: '\x1b[15~',
  F6: '\x1b[17~',
  F7: '\x1b[18~',
  F8: '\x1b[19~',
  F9: '\x1b[20~',
  F10: '\x1b[21~',
  F11: '\x1b[23~',
  F12: '\x1b[24~',
};
const CURSOR_KEYS: Readonly<Record<string, string>> = {
  ArrowUp: 'A',
  ArrowDown: 'B',
  ArrowRight: 'C',
  ArrowLeft: 'D',
  Home: 'H',
  End: 'F',
};

/** What a key sends to the program. Undefined when it is left to the browser. */
export function keySequence(press: KeyPress, hasApplicationKeys: boolean): string | undefined {
  const { key, ctrlKey, altKey, metaKey, shiftKey } = press;
  if (metaKey) return undefined;
  const cursorKey = Object.hasOwn(CURSOR_KEYS, key) ? CURSOR_KEYS[key] : undefined;
  if (cursorKey) {
    const modifier = 1 + (shiftKey ? 1 : 0) + (altKey ? 2 : 0) + (ctrlKey ? 4 : 0);
    if (modifier > 1) return `\x1b[1;${modifier}${cursorKey}`;
    return `\x1b${hasApplicationKeys ? 'O' : '['}${cursorKey}`;
  }
  if (key === 'Tab' && shiftKey) return '\x1b[Z';
  if (Object.hasOwn(KEYS, key)) return `${altKey ? '\x1b' : ''}${KEYS[key]}`;
  if (key.length !== 1 && [...key].length !== 1) return undefined;
  if (ctrlKey) {
    // Copying and pasting stay with the browser when Shift is held as well.
    if (shiftKey) return undefined;
    const code = key.toUpperCase().charCodeAt(0);
    if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code - 0x40);
    return key === ' ' ? '\0' : undefined;
  }
  return `${altKey ? '\x1b' : ''}${key}`;
}
