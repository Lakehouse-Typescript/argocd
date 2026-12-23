/** Source files and the places in them that error messages point at. */

/** One piece of Jsonnet source text: a file, a snippet or the value of an external variable. */
export class SourceFile {
  /** Name shown in error messages. Not necessarily a path, for example `<std>` or `<extvar:name>`. */
  readonly name: string;
  /** Path that relative imports inside this source are resolved against. Empty for anonymous snippets. */
  readonly importPath: string;
  readonly text: string;
  private lineStarts: number[] | undefined;

  constructor(name: string, importPath: string, text: string) {
    this.name = name;
    this.importPath = importPath;
    this.text = text;
  }

  /**
   * One-based line and column of a UTF-16 offset. Like go-jsonnet, the column counts UTF-8 bytes, not
   * characters.
   */
  position(offset: number): { line: number; column: number } {
    const starts = this.starts();
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    const column = Buffer.byteLength(this.text.slice(starts[low]!, offset), 'utf8') + 1;
    return { line: low + 1, column };
  }

  /** The text of a one-based line without its line feed. */
  line(number: number): string {
    const starts = this.starts();
    const begin = starts[number - 1];
    if (begin === undefined) return '';
    const next = starts[number];
    return this.text.slice(begin, next === undefined ? this.text.length : next - 1);
  }

  private starts(): number[] {
    if (this.lineStarts === undefined) {
      const starts = [0];
      for (let at = this.text.indexOf('\n'); at !== -1; at = this.text.indexOf('\n', at + 1)) {
        starts.push(at + 1);
      }
      this.lineStarts = starts;
    }
    return this.lineStarts;
  }
}

/** Accounts for work that has been done or memory that has been used. Throws when there is none left. */
export type Charge = (units: number) => void;

/** A range of a source file, as UTF-16 offsets with an exclusive end. */
export class Span {
  readonly file: SourceFile;
  readonly begin: number;
  readonly end: number;

  constructor(file: SourceFile, begin: number, end: number) {
    this.file = file;
    this.begin = begin;
    this.end = end;
  }

  /** `file:line:column`, `file:line:column-column` or `file:(line:column)-(line:column)`. */
  toString(): string {
    const begin = this.file.position(this.begin);
    const end = this.file.position(this.end);
    const prefix = this.file.name === '' ? '' : `${this.file.name}:`;
    if (begin.line !== end.line) {
      return `${prefix}(${begin.line}:${begin.column})-(${end.line}:${end.column})`;
    }
    const range = begin.column === end.column ? '' : `-${end.column}`;
    return `${prefix}${begin.line}:${begin.column}${range}`;
  }

  /** The complete source lines that the span touches. */
  lines(): string {
    const last = this.file.position(this.end).line;
    const lines: string[] = [];
    for (let line = this.file.position(this.begin).line; line <= last; line++)
      lines.push(this.file.line(line));
    return lines.join('\n');
  }
}

/**
 * Where something happened: a span of source code, or a plain message for steps that have no source, such as
 * "During manifestation". Nodes that the desugaring invents have the empty message.
 */
export type Location = Span | string;

/** One level of a stack trace while it is still attached to the program. */
export interface TraceElement {
  readonly loc: Location;
  /** What the code belongs to, for example `function <f>` or `$` for the top level. */
  readonly context: string | undefined;
}
