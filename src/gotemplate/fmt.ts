/** Go's `fmt` package for template values: `Sprint`, `Sprintln` and `Sprintf`. */

import type { Budget } from './context.ts';
import { canBackquote, formatFloat, quote, quoteRune } from './strconv.ts';
import { fromBytes, isPrint, RUNE_ERROR, runeCount, runeToString, toBytes } from './text.ts';
import { intToString } from './time.ts';
import {
  GoComplex,
  GoFunction,
  GoInt,
  GoMap,
  GoNil,
  GoObject,
  GoSlice,
  typeOf,
  type Value,
} from './values.ts';

/** Widths and precisions beyond this are ignored, as in Go. */
const MAX_NUMBER = 1_000_000;

/** Addresses are meaningless here; every non-nil pointer prints as this one. */
const ADDRESS = 0xc000010000n;

interface Flags {
  width: number | undefined;
  precision: number | undefined;
  minus: boolean;
  plus: boolean;
  sharp: boolean;
  space: boolean;
  zero: boolean;
  plusV: boolean;
  sharpV: boolean;
}

function noFlags(): Flags {
  return {
    width: undefined,
    precision: undefined,
    minus: false,
    plus: false,
    sharp: false,
    space: false,
    zero: false,
    plusV: false,
    sharpV: false,
  };
}

class Printer {
  readonly #budget: Budget;
  #out: string[] = [];
  #length = 0;
  #flags = noFlags();
  #erroring = false;

  constructor(budget: Budget) {
    this.#budget = budget;
  }

  finish(): string {
    this.#budget.text(this.#length);
    return this.#out.join('');
  }

  write(text: string): void {
    this.#length += text.length;
    if (this.#length > this.#budget.limits.maxOutputLength) this.#budget.text(this.#length);
    this.#out.push(text);
  }

  #pad(text: string, zero = this.#flags.zero): void {
    const { width, minus } = this.#flags;
    const missing = width === undefined ? 0 : width - runeCount(text);
    if (missing <= 0) {
      this.write(text);
    } else if (minus) {
      this.write(text);
      this.write(' '.repeat(missing));
    } else {
      this.write((zero ? '0' : ' ').repeat(missing));
      this.write(text);
    }
  }

  #truncate(text: string): string {
    const { precision } = this.#flags;
    if (precision === undefined || text.length <= precision) return text;
    let count = 0;
    let end = 0;
    for (const char of text) {
      if (count++ === precision) break;
      end += char.length;
    }
    return text.slice(0, end);
  }

  #integer(value: bigint, base: number, signed: boolean, verb: string, upper = false): void {
    const f = this.#flags;
    const negative = signed && value < 0n;
    const magnitude = negative ? -value : value;
    let digits = 0;
    if (f.precision !== undefined) {
      digits = f.precision;
      if (digits === 0 && value === 0n) {
        this.write(' '.repeat(f.width ?? 0));
        return;
      }
    } else if (f.zero && !f.minus && f.width !== undefined) {
      digits = f.width;
      if (negative || f.plus || f.space) digits--;
    }
    let text = magnitude.toString(base).padStart(digits, '0');
    if (f.sharp) {
      if (base === 2) text = `0b${text}`;
      else if (base === 8 && text[0] !== '0') text = `0${text}`;
      else if (base === 16) text = `0x${text}`;
    }
    if (upper) text = text.toUpperCase();
    if (verb === 'O') text = `0o${text}`;
    this.#pad((negative ? '-' : f.plus ? '+' : f.space ? ' ' : '') + text, false);
  }

  #hex(value: bigint, prefix: boolean): void {
    const { sharp } = this.#flags;
    this.#flags.sharp = prefix;
    this.#integer(value, 16, false, 'v');
    this.#flags.sharp = sharp;
  }

  #unicode(value: bigint): void {
    const { precision, sharp } = this.#flags;
    let text = `U+${value
      .toString(16)
      .toUpperCase()
      .padStart(Math.max(precision ?? 0, 4), '0')}`;
    if (sharp && value <= 0x10ffffn && isPrint(Number(value))) text += ` '${runeToString(Number(value))}'`;
    this.#pad(text, false);
  }

  #float(value: number, verb: string, defaultPrecision: number): void {
    const f = this.#flags;
    const precision = f.precision ?? defaultPrecision;
    let text = formatFloat(value, verb, precision);
    if (text[0] !== '-' && text[0] !== '+') text = `+${text}`;
    if (f.space && text[0] === '+' && !f.plus) text = ` ${text.slice(1)}`;
    if (text[1] === 'I' || text[1] === 'N') {
      if (text[1] === 'N' && !f.space && !f.plus) text = text.slice(1);
      this.#pad(text, false);
      return;
    }
    if (f.sharp && verb !== 'b') text = keepPoint(text, verb, precision);
    if (!f.plus && text[0] === '+') {
      this.#pad(text.slice(1));
    } else if (f.zero && !f.minus && f.width !== undefined && f.width > text.length) {
      this.write(text[0]! + '0'.repeat(f.width - text.length) + text.slice(1));
    } else {
      this.#pad(text);
    }
  }

  #hexString(text: string, upper: boolean): void {
    const f = this.#flags;
    let bytes = toBytes(text);
    if (f.precision !== undefined) bytes = bytes.subarray(0, f.precision);
    if (bytes.length === 0) {
      this.write((f.zero && !f.minus ? '0' : ' ').repeat(f.width ?? 0));
      return;
    }
    let out = Buffer.from(bytes).toString('hex');
    if (f.space) out = out.replace(/..(?=.)/g, f.sharp ? '$& 0x' : '$& ');
    if (f.sharp) out = `0x${out}`;
    this.#pad(upper ? out.toUpperCase() : out);
  }

  #quoted(text: string): void {
    const cut = this.#truncate(text);
    if (this.#flags.sharp && canBackquote(cut)) this.#pad(`\`${cut}\``);
    else this.#pad(quote(cut, this.#flags.plus));
  }

  #badVerb(value: Value, verb: string): void {
    this.#erroring = true;
    this.write(`%!${verb}(`);
    if (value === null) {
      this.write('<nil>');
    } else {
      this.write(`${typeOf(value)}=`);
      this.arg(value, 'v');
    }
    this.write(')');
    this.#erroring = false;
  }

  #boolean(value: boolean, verb: string): void {
    if (verb === 't' || verb === 'v') this.#pad(String(value));
    else this.#badVerb(value, verb);
  }

  #goInt(int: GoInt, verb: string): void {
    const signed = !int.unsigned;
    switch (verb) {
      case 'v':
        if (this.#flags.sharpV && !signed) this.#hex(int.value, true);
        else this.#integer(int.value, 10, signed, verb);
        break;
      case 'd':
        this.#integer(int.value, 10, signed, verb);
        break;
      case 'b':
        this.#integer(int.value, 2, signed, verb);
        break;
      case 'o':
      case 'O':
        this.#integer(int.value, 8, signed, verb);
        break;
      case 'x':
        this.#integer(int.value, 16, signed, verb);
        break;
      case 'X':
        this.#integer(int.value, 16, signed, verb, true);
        break;
      case 'c':
        this.#pad(runeToString(toRune(int.value)));
        break;
      case 'q':
        this.#pad(quoteRune(toRune(int.value), this.#flags.plus));
        break;
      case 'U':
        this.#unicode(BigInt.asUintN(64, int.value));
        break;
      default:
        this.#badVerb(int, verb);
    }
  }

  #number(value: number, verb: string, owner: Value = value): void {
    if (verb === 'v') this.#float(value, 'g', -1);
    else if ('bgGxX'.includes(verb)) this.#float(value, verb, -1);
    else if ('feE'.includes(verb)) this.#float(value, verb, 6);
    else if (verb === 'F') this.#float(value, 'f', 6);
    else this.#badVerb(owner, verb);
  }

  #complex(value: GoComplex, verb: string): void {
    if (!'vbgGxXfFeE'.includes(verb)) {
      this.#badVerb(value, verb);
      return;
    }
    const { plus } = this.#flags;
    this.write('(');
    this.#number(value.real, verb);
    this.#flags.plus = true;
    this.#number(value.imaginary, verb);
    this.write('i)');
    this.#flags.plus = plus;
  }

  #string(value: string, verb: string, owner: Value = value): void {
    if (verb === 's' || (verb === 'v' && !this.#flags.sharpV)) this.#pad(this.#truncate(value));
    else if (verb === 'v' || verb === 'q') this.#quoted(value);
    else if (verb === 'x' || verb === 'X') this.#hexString(value, verb === 'X');
    else this.#badVerb(owner, verb);
  }

  /** Uses `String()` or `GoString()` when the value has them. */
  #method(value: Value, verb: string): boolean {
    if (this.#erroring) return false;
    if (verb === 'w') {
      this.#badVerb(value, verb);
      return true;
    }
    if (this.#flags.sharpV) {
      const text = value instanceof GoObject ? value.goSyntax() : undefined;
      if (text === undefined) return false;
      this.#pad(this.#truncate(text));
      return true;
    }
    if (!'vsxXq'.includes(verb)) return false;
    const text = stringerText(value);
    if (text === undefined) return false;
    this.#string(text, verb, value);
    return true;
  }

  /** Prints an operand: `printArg` in Go. */
  arg(value: Value, verb: string): void {
    if (value === null) {
      if (verb === 'T' || verb === 'v') this.#pad('<nil>');
      else this.#badVerb(null, verb);
    } else if (verb === 'T') {
      this.#pad(this.#truncate(typeOf(value)));
    } else if (verb === 'p') {
      this.#pointer(value, verb);
    } else if (!this.#method(value, verb)) {
      this.#value(value, verb, 0);
    }
  }

  #pointer(value: Value, verb: string): void {
    const isPointer =
      value instanceof GoFunction ||
      value instanceof GoSlice ||
      value instanceof GoMap ||
      value instanceof GoNil ||
      (value instanceof GoObject && value.type[0] === '*');
    if (!isPointer) {
      this.#badVerb(value, verb);
      return;
    }
    const isNil =
      value instanceof GoNil || (!(value instanceof GoFunction || value instanceof GoObject) && value.isNil);
    const address = isNil ? 0n : ADDRESS;
    if (verb === 'v') {
      if (this.#flags.sharpV) {
        this.write(`(${typeOf(value)})(`);
        if (isNil) this.write('nil');
        else this.#hex(address, true);
        this.write(')');
      } else if (isNil) {
        this.#pad('<nil>');
      } else {
        this.#hex(address, !this.#flags.sharp);
      }
    } else if (verb === 'p') {
      this.#hex(address, !this.#flags.sharp);
    } else if ('bodxX'.includes(verb)) {
      this.#integer(address, { b: 2, o: 8, d: 10 }[verb] ?? 16, false, verb, verb === 'X');
    } else {
      this.#badVerb(value, verb);
    }
  }

  /** Prints an element of a list, map or struct. */
  #element(value: Value, type: string, verb: string, depth: number): void {
    if (value === null) this.write(this.#flags.sharpV ? `${type}(nil)` : '<nil>');
    else if (!this.#method(value, verb)) this.#value(value, verb, depth);
  }

  #sequence(count: number, element: (index: number) => void): void {
    for (let i = 0; i < count; i++) {
      if (i > 0) this.write(this.#flags.sharpV ? ', ' : ' ');
      element(i);
    }
  }

  #value(value: Exclude<Value, null>, verb: string, depth: number): void {
    this.#budget.spend(1);
    const { sharpV, plusV } = this.#flags;
    if (typeof value === 'string') this.#string(value, verb);
    else if (typeof value === 'number') this.#number(value, verb);
    else if (typeof value === 'boolean') this.#boolean(value, verb);
    else if (value instanceof GoInt) this.#goInt(value, verb);
    else if (value instanceof GoComplex) this.#complex(value, verb);
    else if (value instanceof GoMap) {
      this.write(sharpV ? value.type : 'map[');
      if (sharpV && value.isNil) {
        this.write('(nil)');
        return;
      }
      if (sharpV) this.write('{');
      const keys = value.keys();
      this.#sequence(keys.length, (i) => {
        this.#string(keys[i]!, verb);
        this.write(':');
        this.#element(value.get(keys[i]!)!, value.elem, verb, depth + 1);
      });
      this.write(sharpV ? '}' : ']');
    } else if (value instanceof GoSlice && value.elem === 'uint8' && !'vd'.includes(verb)) {
      this.#bytes(value, verb);
    } else if (value instanceof GoSlice) {
      if (sharpV) this.write(value.type === '[]uint8' && depth === 0 ? '[]byte' : value.type);
      if (sharpV && value.isNil) {
        this.write('(nil)');
        return;
      }
      this.write(sharpV ? '{' : '[');
      this.#sequence(value.length, (i) => {
        this.#element(value.at(i), value.elem, verb, depth + 1);
      });
      this.write(sharpV ? '}' : ']');
    } else if (value instanceof GoObject && (depth === 0 || value.type[0] !== '*')) {
      const pointer = value.type[0] === '*';
      if (pointer) this.write('&');
      if (sharpV) this.write(pointer ? value.type.slice(1) : value.type);
      this.write('{');
      const fields = value.fields();
      this.#sequence(fields.length, (i) => {
        const field = fields[i]!;
        if (plusV || sharpV) this.write(`${field.name}:`);
        this.#element(field.value, field.type, verb, depth + 1);
      });
      this.write('}');
    } else {
      this.#pointer(value, verb);
    }
  }

  /** A byte slice is a text for the verbs that texts have. */
  #bytes(value: GoSlice, verb: string): void {
    if (!'sqxX'.includes(verb)) {
      this.write('[');
      this.#sequence(value.length, (i) => this.#value(value.at(i) as GoInt, verb, 1));
      this.write(']');
      return;
    }
    const bytes = value.toArray().map((byte) => Number((byte as GoInt).value));
    this.#string(fromBytes(Uint8Array.from(bytes)), verb);
  }

  /** `Printf`. */
  format(format: string, args: readonly Value[]): void {
    const end = format.length;
    let argument = 0;
    let afterIndex = false;
    let reordered = false;
    let goodArgument = true;

    const argumentIndex = (at: number): number => {
      afterIndex = false;
      if (format[at] !== '[') return at;
      reordered = true;
      const close = format.indexOf(']', at + 1);
      if (end - at < 3 || close < 0) {
        goodArgument = false;
        return at + 1;
      }
      const digits = format.slice(at + 1, close);
      const parsed = /^[0-9]+$/.test(digits) ? readNumber(digits, 0) : undefined;
      const valid = parsed?.value !== undefined && parsed.next === digits.length;
      if (valid && parsed.value! >= 1 && parsed.value! <= args.length) {
        argument = parsed.value! - 1;
        afterIndex = true;
      } else {
        goodArgument = false;
        afterIndex = valid;
      }
      return close + 1;
    };

    const intArgument = (): number | undefined => {
      if (argument >= args.length) return undefined;
      const value = args[argument++]!;
      if (!(value instanceof GoInt)) return undefined;
      const number = Number(value.value);
      return Math.abs(number) > MAX_NUMBER ? undefined : number;
    };

    for (let i = 0; i < end; ) {
      goodArgument = true;
      const percent = format.indexOf('%', i);
      if (percent !== i) this.write(format.slice(i, percent < 0 ? end : percent));
      if (percent < 0) break;
      i = percent + 1;
      this.#budget.spend(1);

      const flags = noFlags();
      this.#flags = flags;
      flagLoop: for (; i < end; i++) {
        switch (format[i]) {
          case '#':
            flags.sharp = true;
            break;
          case '0':
            flags.zero = true;
            break;
          case '+':
            flags.plus = true;
            break;
          case '-':
            flags.minus = true;
            break;
          case ' ':
            flags.space = true;
            break;
          default:
            break flagLoop;
        }
      }

      i = argumentIndex(i);
      if (format[i] === '*') {
        i++;
        flags.width = intArgument();
        if (flags.width === undefined) this.write('%!(BADWIDTH)');
        if (flags.width !== undefined && flags.width < 0) {
          flags.width = -flags.width;
          flags.minus = true;
          flags.zero = false;
        }
        afterIndex = false;
      } else {
        const width = readNumber(format, i);
        flags.width = width.value;
        i = width.next;
        if (afterIndex && flags.width !== undefined) goodArgument = false;
      }

      if (i + 1 < end && format[i] === '.') {
        i++;
        if (afterIndex) goodArgument = false;
        i = argumentIndex(i);
        if (format[i] === '*') {
          i++;
          flags.precision = intArgument();
          if (flags.precision !== undefined && flags.precision < 0) flags.precision = undefined;
          if (flags.precision === undefined) this.write('%!(BADPREC)');
          afterIndex = false;
        } else {
          const precision = readNumber(format, i);
          flags.precision = precision.value ?? 0;
          i = precision.next;
        }
      }

      if (!afterIndex) i = argumentIndex(i);
      if (i >= end) {
        this.write('%!(NOVERB)');
        break;
      }
      const code = format.codePointAt(i)!;
      const verb = runeToString(code);
      i += code > 0xffff ? 2 : 1;

      if (verb === '%') {
        this.write('%');
      } else if (!goodArgument) {
        this.write(`%!${verb}(BADINDEX)`);
      } else if (argument >= args.length) {
        this.write(`%!${verb}(MISSING)`);
      } else {
        if (verb === 'v' || verb === 'w') {
          flags.sharpV = flags.sharp;
          flags.sharp = false;
          flags.plusV = flags.plus;
          flags.plus = false;
        }
        this.arg(args[argument++]!, verb);
      }
    }

    if (!reordered && argument < args.length) {
      this.#flags = noFlags();
      this.write('%!(EXTRA ');
      args.slice(argument).forEach((value, i) => {
        if (i > 0) this.write(', ');
        if (value === null) {
          this.write('<nil>');
        } else {
          this.write(`${typeOf(value)}=`);
          this.arg(value, 'v');
        }
      });
      this.write(')');
    }
  }
}

function toRune(value: bigint): number {
  return value < 0n || value > 0x10ffffn ? RUNE_ERROR : Number(value);
}

function readNumber(text: string, at: number): { value: number | undefined; next: number } {
  let value: number | undefined;
  let i = at;
  for (; i < text.length; i++) {
    const digit = text.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) break;
    if ((value ?? 0) > MAX_NUMBER) return { value: undefined, next: text.length };
    value = (value ?? 0) * 10 + digit;
  }
  return { value, next: i };
}

/** The `#` flag: always print a decimal point and keep trailing zeros. `text` starts with its sign. */
function keepPoint(text: string, verb: string, precision: number): string {
  let digits = 'gGx'.includes(verb) ? (precision === -1 ? 6 : precision) : 0;
  const isHex = verb === 'x' || verb === 'X';
  const split = text.search(isHex ? /[pP]/ : /[eE]/);
  let number = split < 0 ? text : text.slice(0, split);
  const tail = split < 0 ? '' : text.slice(split);
  let significant = false;
  for (const char of number.slice(1)) {
    if (char === '.') continue;
    if (char !== '0') significant = true;
    if (significant) digits--;
  }
  if (!number.includes('.')) {
    if (number.length === 2 && number[1] === '0') digits--;
    number += '.';
  }
  return number + '0'.repeat(Math.max(digits, 0)) + tail;
}

/** The result of the `String` method of a value, when its type has one. */
export function stringerText(value: Value): string | undefined {
  if (value instanceof GoInt) return intToString(value);
  return value instanceof GoObject ? value.goString() : undefined;
}

/** `fmt.Sprint`: a space goes between two operands when neither is a string. */
export function sprint(budget: Budget, args: readonly Value[]): string {
  if (args.length === 1 && typeof args[0] === 'string') return args[0];
  const printer = new Printer(budget);
  args.forEach((arg, i) => {
    if (i > 0 && typeof arg !== 'string' && typeof args[i - 1] !== 'string') printer.write(' ');
    printer.arg(arg, 'v');
  });
  return printer.finish();
}

/** `fmt.Sprintln`. */
export function sprintln(budget: Budget, args: readonly Value[]): string {
  const printer = new Printer(budget);
  args.forEach((arg, i) => {
    if (i > 0) printer.write(' ');
    printer.arg(arg, 'v');
  });
  printer.write('\n');
  return printer.finish();
}

/** `fmt.Sprintf`. */
export function sprintf(budget: Budget, format: string, args: readonly Value[]): string {
  const printer = new Printer(budget);
  printer.format(format, args);
  return printer.finish();
}
