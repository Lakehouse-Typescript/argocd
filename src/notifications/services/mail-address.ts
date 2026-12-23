/** Reads mail addresses like Go's `net/mail`: `ops@example.com`, `Ops <ops@example.com>`, `ops@example.com (Ops)`. */
import { isIP } from 'node:net';
import { ArgoError } from '../../errors.ts';
import { quote, quoteRune } from '../../gotemplate/strconv.ts';

const failed = (reason: string): ArgoError => new ArgoError('INVALID_ARGUMENT', `mail: ${reason}`);

/** Visible characters of ASCII and all others except the special ones. */
const isAtomCharacter = (char: string): boolean => /^[^\x00-\x20\x7f()<>[\]:;@\\,"]$/u.test(char);

/** The address in `text` without the name. Throws INVALID_ARGUMENT. Groups are not supported. */
export function parseMailAddress(text: string): string {
  const reader = new Reader(text);
  reader.skipSpace();
  if (reader.isDone) throw failed('no address');
  const start = reader.position;
  let address: string;
  try {
    address = reader.address();
  } catch {
    reader.position = start;
    address = reader.namedAddress();
  }
  reader.skipComments();
  if (!reader.isDone) throw failed(`expected single address, got ${quote(reader.rest)}`);
  return address;
}

class Reader {
  readonly #characters: string[];
  position = 0;

  constructor(text: string) {
    this.#characters = [...text];
  }

  get isDone(): boolean {
    return this.position >= this.#characters.length;
  }

  get rest(): string {
    return this.#characters.slice(this.position).join('');
  }

  get #next(): string {
    return this.#characters[this.position] ?? '';
  }

  skipSpace(): void {
    while (this.#next === ' ' || this.#next === '\t') this.position++;
  }

  /** Skips spaces and texts in parentheses. */
  skipComments(): void {
    this.skipSpace();
    while (this.#take('(')) {
      let depth = 1;
      while (!this.isDone && depth > 0) {
        if (this.#next === '\\') this.position++;
        else if (this.#next === '(') depth++;
        else if (this.#next === ')') depth--;
        this.position++;
      }
      if (depth > 0) throw failed('misformatted parenthetical comment');
      this.skipSpace();
    }
  }

  /** A name and an address in angle brackets. */
  namedAddress(): string {
    const name = this.#next === '<' ? '' : this.#phrase();
    this.skipSpace();
    if (!this.#take('<')) {
      const isAtom = [...name].every(isAtomCharacter);
      throw failed(isAtom ? "missing '@' or angle-addr" : 'no angle-addr');
    }
    const address = this.address();
    if (!this.#take('>')) throw failed('unclosed angle-addr');
    return address;
  }

  address(): string {
    this.skipSpace();
    if (this.isDone) throw failed('no addr-spec');
    const isQuoted = this.#next === '"';
    const local = isQuoted ? this.#quoted() : this.#dotAtom();
    if (local === '') throw failed('empty quoted string in addr-spec');
    if (!this.#take('@')) throw failed('missing @ in addr-spec');
    this.skipSpace();
    if (this.isDone) throw failed('no domain in addr-spec');
    return `${local}@${this.#next === '[' ? this.#domainLiteral() : this.#dotAtom()}`;
  }

  #take(character: string): boolean {
    if (this.#next !== character) return false;
    this.position++;
    return true;
  }

  #phrase(): string {
    const words: string[] = [];
    for (;;) {
      if (words.length > 0) this.skipComments();
      this.skipSpace();
      if (this.isDone) return words.join(' ');
      try {
        words.push(this.#next === '"' ? this.#quoted() : this.#atom());
      } catch (error) {
        if (words.length > 0 || !(error instanceof ArgoError)) return words.join(' ');
        throw failed(`missing word in phrase: ${error.message}`);
      }
    }
  }

  #atom(): string {
    const start = this.position;
    while (isAtomCharacter(this.#next)) this.position++;
    if (start === this.position) throw failed('invalid string');
    return this.#characters.slice(start, this.position).join('');
  }

  #dotAtom(): string {
    const atom = this.#atom();
    if (atom.startsWith('.')) throw failed('leading dot in atom');
    if (atom.includes('..')) throw failed('double dot in atom');
    if (atom.endsWith('.')) throw failed('trailing dot in atom');
    return atom;
  }

  #quoted(): string {
    let text = '';
    for (let position = this.position + 1; ; position++) {
      let character = this.#characters[position];
      if (character === '"') {
        this.position = position + 1;
        return text;
      }
      if (character === '\\') character = this.#characters[++position];
      if (character === undefined) throw failed('unclosed quoted-string');
      if (/[\x00-\x08\x0a-\x1f\x7f]/.test(character)) {
        throw failed(`bad character in quoted-string: ${quoteRune(character.codePointAt(0) ?? 0)}`);
      }
      text += character;
    }
  }

  /** An IP address in square brackets. */
  #domainLiteral(): string {
    const end = this.#characters.indexOf(']', this.position);
    if (end === -1) throw failed('unclosed domain-literal');
    const text = this.#characters.slice(this.position + 1, end).join('');
    const isValid = text.startsWith('IPv6:') ? isIP(text.slice(5)) === 6 : isIP(text) === 4;
    if (!isValid) throw failed(`invalid IP address in domain-literal: ${quote(text)}`);
    this.position = end + 1;
    return `[${text}]`;
  }
}
