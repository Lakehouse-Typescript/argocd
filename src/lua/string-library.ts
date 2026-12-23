/** The `string` library: a port of gopher-lua's `stringlib.go`. */

import { checkTypes, libraryTable, libraryTemplate } from './base-library.ts';
import { goSprintf } from './go-format.ts';
import { chargeSteps, chargeString } from './limits.ts';
import { formatNumber } from './number.ts';
import { findMatches, isPositionCapture, type Match, PatternError, positionOf } from './pattern.ts';
import { isTruthy, type LuaState, type LuaThread } from './thread.ts';
import {
  builtinFunction,
  fromLuaString,
  type LuaFunction,
  LuaTable,
  LuaUserData,
  type LuaValue,
  toLuaString,
} from './value.ts';

/** Converts a position given by a script, counted from 1 or from the end, to an offset. */
function toOffset(length: number, position: number, isStart: boolean): number {
  let offset = isStart && position !== 0 ? position - 1 : position;
  if (offset < 0) {
    offset += length + 1;
  }
  offset = Math.max(0, offset);
  return isStart ? offset : Math.min(offset, length);
}

function find(L: LuaThread, pattern: string, text: string, offset: number, limit: number): Match[] {
  try {
    return findMatches(pattern, text, offset, limit);
  } catch (error) {
    if (error instanceof PatternError) {
      throw L.error(error.message);
    }
    throw error;
  }
}

/** Text or position of a capture, given the index of its first entry in the match. */
function capture(text: string, match: Match, index: number): string | number {
  const start = positionOf(match, index);
  return isPositionCapture(match, index) ? start : text.slice(start, positionOf(match, index + 1));
}

/** Pushes all captures from entry `from` on and returns their number. */
function pushCaptures(L: LuaThread, text: string, match: Match, from: number): number {
  for (let i = from; i < match.length; i += 2) {
    L.push(capture(text, match, i));
  }
  return (match.length - from) / 2;
}

/**
 * Expands `%x` in a template. `expand` returns the replacement for the character after the percent sign, or undefined
 * to keep both characters; `%%` stands for a percent sign.
 */
export function expandTemplate(template: string, expand: (char: string) => string | undefined): string {
  let at = template.indexOf('%');
  if (at < 0) {
    return template;
  }
  let result = '';
  let start = 0;
  while (at >= 0 && at < template.length - 1) {
    const char = template.charAt(at + 1);
    result += template.slice(start, at) + (char === '%' ? char : (expand(char) ?? `%${char}`));
    start = at + 2;
    at = template.indexOf('%', start);
  }
  return result + template.slice(start);
}

/** The replacement text for one match, or undefined to keep the matched text. */
type Replacer = (match: Match) => string | undefined;

function templateReplacer(L: LuaThread, text: string, template: string): Replacer {
  return (match) =>
    expandTemplate(template, (char) => {
      const digit = char.charCodeAt(0) - 48;
      if (!(digit >= 0 && digit <= 9)) {
        return undefined;
      }
      if (digit > 1 && digit * 2 >= match.length) {
        throw L.error('invalid capture index');
      }
      return String(capture(text, match, digit * 2 < match.length ? digit * 2 : 0));
    });
}

function tableReplacer(L: LuaThread, text: string, table: LuaTable): Replacer {
  return (match) => replacement(L.index(table, capture(text, match, match.length > 2 ? 2 : 0)));
}

function functionReplacer(L: LuaThread, text: string, fn: LuaFunction): Replacer {
  return (match) => {
    L.push(fn);
    L.call(pushCaptures(L, text, match, match.length > 2 ? 2 : 0), 1);
    return replacement(L.pop());
  };
}

function replacement(value: LuaValue): string | undefined {
  if (!isTruthy(value)) {
    return undefined;
  }
  return typeof value === 'string' ? value : typeof value === 'number' ? formatNumber(value) : '';
}

function replace(text: string, matches: Match[], replacer: Replacer): string {
  const parts: string[] = [];
  let size = 0;
  let end = 0;
  for (const match of matches) {
    const part = replacer(match);
    if (part !== undefined) {
      const between = text.slice(end, positionOf(match, 0));
      parts.push(between, part);
      end = positionOf(match, 1);
      size += between.length + part.length;
      chargeSteps(8);
      chargeString(part.length);
    }
  }
  parts.push(text.slice(end));
  chargeString(size + text.length - end);
  return parts.join('');
}

/** Upper-case letter for a lower-case Greek letter with iota subscript, which JavaScript expands to two letters. */
function upperCaseWithSubscript(char: string): string {
  const code = char.codePointAt(0)!;
  for (const candidate of [code + 8, code + 9]) {
    const upper = String.fromCodePoint(candidate);
    if (code >= 0x1f80 && code < 0x2000 && upper.toLowerCase() === char) {
      return upper;
    }
  }
  return char;
}

const isSingle = (text: string): boolean => text.length === String.fromCodePoint(text.codePointAt(0)!).length;

/** Changes the case character by character, as Go does: a character never becomes several. */
function changeCase(text: string, toUpper: boolean): string {
  chargeString(text.length);
  chargeSteps(text.length >> 3);
  if (/^[\x00-\x7f]*$/.test(text)) {
    return toUpper ? text.toUpperCase() : text.toLowerCase();
  }
  chargeSteps(text.length * 4);
  const result = fromLuaString(text).replace(/[^\x00-\x7f]|[a-zA-Z]+/gu, (part) => {
    const changed = toUpper ? part.toUpperCase() : part.toLowerCase();
    if (/^[a-z]/i.test(part) || isSingle(changed)) {
      return changed;
    }
    return toUpper ? upperCaseWithSubscript(part) : part === '\u0130' ? 'i' : part;
  });
  return toLuaString(result);
}

/** State of a `gmatch` loop. */
class Matches {
  readonly text: string;
  readonly list: Match[];
  position = 0;

  constructor(text: string, list: Match[]) {
    this.text = text;
    this.list = list;
  }
}

const GMATCH_NEXT = builtinFunction((L) => {
  const data = L.arg(1);
  if (!(data instanceof LuaUserData)) {
    throw L.typeError(1, 'userdata');
  }
  const matches = data.value;
  if (!(matches instanceof Matches)) {
    throw L.panic('interface conversion: interface {} is nil, not *lua.strMatchData');
  }
  const match = matches.list[matches.position++];
  if (match === undefined) {
    return 0;
  }
  return pushCaptures(L, matches.text, match, match.length > 2 ? 2 : 0);
});

const STRING_LIBRARY = libraryTemplate({
  byte(L) {
    const text = L.checkString(1);
    const { length } = text;
    let start = L.optInt(2, 1) - 1;
    let end = L.optInt(3, -1);
    if (start < 0) {
      start += length + 1;
    }
    if (end < 0) {
      end += length + 1;
    }
    if (L.argCount === 2) {
      if (start < 0 || start >= length) {
        return 0;
      }
      L.push(text.charCodeAt(start));
      return 1;
    }
    start = Math.max(start, 0);
    end = Math.min(end, length);
    if (end <= start) {
      return 0;
    }
    L.reserve(end - start);
    for (let i = start; i < end; i++) {
      L.push(text.charCodeAt(i));
    }
    return end - start;
  },
  char(L) {
    let text = '';
    const count = L.argCount;
    for (let i = 1; i <= count; i++) {
      text += String.fromCharCode(((L.checkInt(i) % 256) + 256) % 256);
    }
    L.push(text);
    return 1;
  },
  dump(L) {
    throw L.error('GopherLua does not support the string.dump');
  },
  find(L) {
    const text = L.checkString(1);
    const pattern = L.checkString(2);
    if (pattern === '') {
      L.push(1);
      L.push(0);
      return 2;
    }
    const offset = toOffset(text.length, L.optInt(3, 1), true);
    if (L.argCount === 4 && isTruthy(L.arg(4))) {
      if (offset > text.length) {
        throw L.panic(`runtime error: slice bounds out of range [${offset}:${text.length}]`);
      }
      chargeSteps((text.length - offset) >> 3);
      const at = text.indexOf(pattern, offset);
      if (at < 0) {
        L.push(undefined);
        return 1;
      }
      L.push(at + 1);
      L.push(at + pattern.length);
      return 2;
    }
    const match = find(L, pattern, text, offset, 1)[0];
    if (match === undefined) {
      L.push(undefined);
      return 1;
    }
    L.push(positionOf(match, 0) + 1);
    L.push(positionOf(match, 1));
    return 2 + pushCaptures(L, text, match, 2);
  },
  format(L) {
    const format = L.checkString(1);
    const args: LuaValue[] = [];
    for (let i = 2; i <= L.argCount; i++) {
      args.push(L.arg(i));
    }
    chargeSteps(format.length + args.length * 8);
    // Arguments beyond the number of verbs are dropped, so that Go does not complain about them.
    const verbs = format.split('%').length - 1 - (format.split('%%').length - 1);
    L.push(goSprintf(format, args.slice(0, verbs)));
    return 1;
  },
  gsub(L) {
    const text = L.checkString(1);
    const pattern = L.checkString(2);
    checkTypes(L, 3, 'string', 'table', 'function');
    const target = L.arg(3);
    const limit = L.optInt(4, -1);
    let replacer: Replacer;
    if (typeof target === 'string') {
      replacer = templateReplacer(L, text, target);
    } else if (target instanceof LuaTable) {
      replacer = tableReplacer(L, text, target);
    } else {
      replacer = functionReplacer(L, text, L.checkFunction(3));
    }
    const matches = find(L, pattern, text, 0, limit);
    L.push(matches.length === 0 ? L.arg(1) : replace(text, matches, replacer));
    L.push(matches.length);
    return 2;
  },
  len(L) {
    L.push(L.checkString(1).length);
    return 1;
  },
  lower(L) {
    L.push(changeCase(L.checkString(1), false));
    return 1;
  },
  match(L) {
    const text = L.checkString(1);
    const pattern = L.checkString(2);
    let offset = L.optInt(3, 1);
    if (offset < 0) {
      offset += text.length + 1;
    }
    const match = find(L, pattern, text, Math.max(offset - 1, 0), 1)[0];
    return match === undefined ? 0 : pushCaptures(L, text, match, match.length > 2 ? 2 : 0);
  },
  rep(L) {
    const text = L.checkString(1);
    const count = Math.max(L.checkInt(2), 0);
    chargeString(text.length * count);
    L.push(text.length === 0 ? '' : text.repeat(count));
    return 1;
  },
  reverse(L) {
    const text = L.checkString(1);
    chargeSteps(text.length >> 1);
    chargeString(text.length);
    L.push(Buffer.from(text, 'latin1').reverse().toString('latin1'));
    return 1;
  },
  sub(L) {
    const text = L.checkString(1);
    const start = toOffset(text.length, L.checkInt(2), true);
    const end = toOffset(text.length, L.optInt(3, -1), false);
    L.push(end < start ? '' : text.slice(start, end));
    return 1;
  },
  upper(L) {
    L.push(changeCase(L.checkString(1), true));
    return 1;
  },
});

const GMATCH = builtinFunction((L) => {
  const text = L.checkString(1);
  const pattern = L.checkString(2);
  // All matches are searched before the loop starts, as in the original.
  const matches = find(L, pattern, text, 0, -1);
  L.push(GMATCH_NEXT);
  L.push(new LuaUserData(new Matches(text, matches)));
  return 2;
});

/** Installs the library. The library table is also the metatable of strings, which makes `("x"):rep(3)` work. */
export function openString(state: LuaState): void {
  const library = libraryTable(STRING_LIBRARY);
  library.setString('gmatch', GMATCH);
  library.setString('gfind', GMATCH);
  library.setString('__index', library);
  state.typeMetatables.set('string', library);
  state.globals.setString('string', library);
}
