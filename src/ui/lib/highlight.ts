/** Splits lines of YAML into parts that are shown in different colours. */

/** What a part of a line is. */
export type TokenType = 'key' | 'string' | 'literal' | 'comment' | 'mark' | 'text';

/** A part of a line. */
export interface Token {
  readonly type: TokenType;
  readonly text: string;
}

// Each expression only looks ahead over characters that it takes, so all of them run in linear time.
const START = /^(\s*(?:- +)*)(.*)$/s;
const KEY = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'#:{[&*!|>%@`][^:#]*(?::[^\s:#][^:#]*)*)(:)(?=\s|$)/;
const LITERAL = /^(?:true|false|null|~|[-+]?(?:\d[\d_]*)(?:\.\d+)?(?:[eE][-+]?\d+)?)$/;
const LONGEST = 2000;

/** The parts of one line. The text in blocks after `|` is not known to be one, so it may be coloured like YAML. */
export function tokenize(line: string): Token[] {
  if (line.length > LONGEST) return [{ type: 'text', text: line }];
  if (/^\s*#/.test(line)) return [{ type: 'comment', text: line }];
  const [, lead = '', rest = ''] = START.exec(line) ?? [];
  const tokens: Token[] = [];
  const push = (type: TokenType, text: string): void => {
    if (text !== '') tokens.push({ type, text });
  };
  push('mark', lead);
  const key = KEY.exec(rest);
  if (key) {
    push('key', key[1] ?? '');
    push('mark', ':');
  }
  const value = key ? rest.slice(key[0].length) : rest;
  const text = value.trim();
  const space = value.slice(0, value.length - value.trimStart().length);
  push('text', space);
  if (LITERAL.test(text)) push('literal', value.slice(space.length));
  else if (/^[|>][-+\d]*$/.test(text)) push('mark', value.slice(space.length));
  else push(text === '' ? 'text' : 'string', value.slice(space.length));
  return tokens;
}
