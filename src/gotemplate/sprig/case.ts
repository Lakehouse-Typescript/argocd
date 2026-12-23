/** Case conversion of identifiers: `github.com/huandu/xstrings`. */

import {
  canonical,
  isLetter,
  isNumber,
  isPunct,
  isSpace,
  isUpper,
  RUNE_ERROR,
  runeToString,
  toLowerRune,
  toRunes,
  toUpperRune,
} from '../text.ts';

function isConnector(rune: number): boolean {
  return rune === 0x2d || rune === 0x5f || isSpace(rune);
}

/** `ToPascalCase`: `some_words` becomes `SomeWords`; doubled and leading connectors stay. */
export function toPascalCase(text: string): string {
  const runes = toRunes(text);
  let at = 0;
  let out = '';
  while (at < runes.length && isConnector(runes[at]!)) out += runeToString(runes[at++]!);
  // A text of connectors only gets its last one twice; the library has this bug, too.
  if (at === runes.length) return out + (at === 0 ? '' : runeToString(runes[at - 1]!));
  let current = runes[at++]!;
  let lowerFollowing = isUpper(current);
  current = toUpperRune(current);
  for (; at < runes.length; at++) {
    const previous = current;
    current = runes[at]!;
    if (isConnector(current) && isConnector(previous)) {
      out += runeToString(previous);
    } else if (isConnector(previous)) {
      lowerFollowing = isUpper(current);
      current = toUpperRune(current);
    } else {
      if (lowerFollowing) {
        if (isUpper(current)) current = toLowerRune(current);
        else lowerFollowing = false;
      }
      out += runeToString(previous);
    }
  }
  return out + runeToString(current);
}

/** Letters except the common Chinese ones, which form words without spaces. */
function isAlphabetic(rune: number): boolean {
  const isIdeograph =
    (rune >= 0x4e00 && rune <= 0x9fcc) ||
    (rune >= 0x3400 && rune <= 0x4d85) ||
    (rune >= 0x20000 && rune <= 0x2b81d);
  return isLetter(rune) && !isIdeograph;
}

type WordKind = 'invalid' | 'number' | 'upper' | 'alphabet' | 'connector' | 'punct' | 'other';

interface Word {
  readonly kind: WordKind;
  readonly text: string;
}

const END: Word = { kind: 'invalid', text: '' };

/** Splits a text into words of one kind, the way `nextWord` does. */
class WordReader {
  readonly #chars: readonly string[];
  #at = 0;

  constructor(text: string) {
    this.#chars = [...canonical(text)];
  }

  get done(): boolean {
    return this.#at >= this.#chars.length;
  }

  /** The next valid character and where it ends; the previous one again when only broken ones are left. */
  #peek(previous: number): { rune: number; end: number } {
    for (let i = this.#at; i < this.#chars.length; i++) {
      const rune = this.#chars[i]!.codePointAt(0)!;
      const isBroken = rune === RUNE_ERROR || (rune >= 0xd800 && rune <= 0xdfff);
      if (!isBroken) return { rune, end: i + 1 };
    }
    return { rune: previous, end: this.#chars.length };
  }

  /** Reads on while `belongs` holds; returns the first character that does not belong. */
  #run(previous: number, belongs: (rune: number) => boolean): number {
    let rune = previous;
    while (!this.done) {
      const next = this.#peek(rune);
      rune = next.rune;
      if (!belongs(rune)) break;
      this.#at = next.end;
    }
    return rune;
  }

  next(): Word {
    if (this.done) return END;
    const start = this.#at;
    const { rune, end } = this.#peek(RUNE_ERROR);
    this.#at = end;
    const kind = this.#read(rune);
    return { kind, text: this.#chars.slice(start, this.#at).join('') };
  }

  #read(rune: number): WordKind {
    if (rune === RUNE_ERROR) return 'invalid';
    if (isConnector(rune)) {
      this.#run(rune, isConnector);
      return 'connector';
    }
    if (isPunct(rune)) {
      this.#run(rune, isPunct);
      return 'punct';
    }
    if (isUpper(rune)) {
      this.#readUpper(rune);
      return 'upper';
    }
    if (isAlphabetic(rune)) {
      this.#run(rune, (r) => isAlphabetic(r) && !isUpper(r));
      return 'alphabet';
    }
    if (isNumber(rune)) {
      this.#run(rune, isNumber);
      return 'number';
    }
    this.#run(rune, (r) => !(isConnector(r) || isAlphabetic(r) || isNumber(r) || isPunct(r)));
    return 'other';
  }

  #readUpper(first: number): void {
    if (this.done) return;
    const { rune, end } = this.#peek(first);
    if (isUpper(rune)) {
      let previousEnd = this.#at;
      this.#at = end;
      let next = rune;
      while (!this.done) {
        const peeked = this.#peek(next);
        next = peeked.rune;
        if (!isUpper(next)) break;
        previousEnd = this.#at;
        this.#at = peeked.end;
      }
      // "HTTPStatus" is "HTTP" and "Status": the last capital belongs to the next word.
      if (!this.done && isAlphabetic(next)) this.#at = previousEnd;
    } else if (isAlphabetic(rune)) {
      this.#at = end;
      this.#run(rune, (r) => isAlphabetic(r) && !isUpper(r));
    }
  }
}

/** `ToSnakeCase` and `ToKebabCase`: `FirstName` becomes `first_name`. */
export function toDelimitedCase(text: string, connector: '_' | '-'): string {
  const words = new WordReader(text);
  let out = '';
  const write = ({ kind, text: part }: Word, as: WordKind = kind): void => {
    if (as !== 'upper' && as !== 'connector') {
      out += part;
      return;
    }
    for (const rune of toRunes(part)) out += isConnector(rune) ? connector : runeToString(toLowerRune(rune));
  };
  const isWord = (kind: WordKind): boolean => kind === 'alphabet' || kind === 'number';
  const needsConnector = (kind: WordKind): boolean => kind !== 'connector' && kind !== 'punct';

  let word = words.next();
  while (!words.done) {
    if (word.kind !== 'connector') write(word);
    const previous = word;
    word = words.next();
    if (previous.kind === 'number') {
      while (isWord(word.kind)) {
        write(word);
        word = words.next();
      }
      if (word.kind !== 'invalid' && needsConnector(word.kind)) out += connector;
    } else if (previous.kind === 'connector') {
      write(previous);
    } else if (previous.kind === 'punct') {
      // Punctuation separates words by itself.
    } else if (word.kind !== 'number') {
      if (needsConnector(word.kind)) out += connector;
    } else if (!words.done) {
      const number = word;
      word = words.next();
      if (word.kind !== 'alphabet') {
        // The number belongs to the previous word: "Bld4Floor" is "bld4_floor".
        write(number);
        if (needsConnector(word.kind)) out += connector;
        continue;
      }
      // Lower-case letters follow the number: "HTTP2xx" is "http_2xx".
      out += connector;
      write(number);
      while (isWord(word.kind)) {
        write(word);
        word = words.next();
      }
      if (word.kind !== 'invalid' && needsConnector(word.kind)) out += connector;
    }
  }
  write(word);
  return out;
}
