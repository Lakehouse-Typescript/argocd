/** Reads and writes mail addresses as Go's `net/mail` does, for the author fields of commit references. */
import { isIPv4, isIPv6 } from 'node:net';

/** A mail address with the name of its owner; the name may be empty. */
export interface MailAddress {
  name: string;
  address: string;
}

/** Characters of an atom: everything visible except the special characters of RFC 5322. */
const ATOM = /^[^\x00-\x20\x7f()<>[\]:;@\\,".]+$/;
const ATOM_START = /^[^\x00-\x20\x7f()<>[\]:;@\\,"]+/;
const QUOTED_START = /^"((?:[^\x00-\x08\x0a-\x1f\x7f"\\]|\\[^\x00-\x08\x0a-\x1f\x7f])*)"/;
const DOMAIN_LITERAL_START = /^\[([^\x00-\x20\x7f[\]\\]*)\]/;

/** Reads one address such as `Jane Doe <jane@example.com>`; throws when the text is something else. */
export function parseAddress(text: string): MailAddress {
  const parser = new AddressParser(text);
  const addresses = parser.address(true);
  parser.skipComments();
  if (parser.rest !== '')
    throw new Error(`mail: expected single address, got ${JSON.stringify(parser.rest)}`);
  const [address, ...others] = addresses;
  if (!address) throw new Error('mail: empty group');
  if (others.length > 0) throw new Error('mail: group with multiple addresses');
  return address;
}

/** Writes an address in the form of RFC 5322, with quotes and encoded words where they are needed. */
export function formatAddress({ name, address }: MailAddress): string {
  const at = address.lastIndexOf('@');
  const local = at < 0 ? address : address.slice(0, at);
  const domain = at < 0 ? '' : address.slice(at + 1);
  const isPlain = local.split('.').every((part) => ATOM.test(part)) || local === '';
  const text = `<${isPlain ? local : quoted(local)}@${domain}>`;
  if (name === '') return text;
  if (/^[\t\x20-\x7e]*$/.test(name)) return `${quoted(name)} ${text}`;
  return `${/["#$%&'(),.:;<>@[\]^`{|}~]/.test(name) ? encodeBase64(name) : encodeQ(name)} ${text}`;
}

const quoted = (text: string): string => `"${text.replace(/[\\"]/g, '\\$&')}"`;

class AddressParser {
  rest: string;

  constructor(text: string) {
    this.rest = text;
  }

  address(allowGroup: boolean): MailAddress[] {
    this.#skipSpace();
    if (this.rest === '') throw new Error('mail: no address');
    const start = this.rest;
    let address: string | undefined;
    try {
      address = this.#addressSpec();
    } catch {
      this.rest = start;
    }
    if (address !== undefined) {
      this.#skipSpace();
      return [{ name: this.rest.startsWith('(') ? commentWords(this.#comment()) : '', address }];
    }
    const name = this.rest.startsWith('<') ? '' : this.#phrase();
    this.#skipSpace();
    if (allowGroup && this.#consume(':')) return this.#group();
    if (!this.#consume('<')) throw new Error("mail: missing '@' or angle-addr");
    address = this.#addressSpec();
    if (!this.#consume('>')) throw new Error('mail: unclosed angle-addr');
    return [{ name, address }];
  }

  skipComments(): void {
    this.#skipSpace();
    while (this.rest.startsWith('(')) {
      this.#comment();
      this.#skipSpace();
    }
  }

  #group(): MailAddress[] {
    const group: MailAddress[] = [];
    this.#skipSpace();
    while (!this.#consume(';')) {
      if (group.length > 0 && !this.#consume(',')) throw new Error('mail: expected comma');
      group.push(...this.address(false));
      this.skipComments();
    }
    this.skipComments();
    return group;
  }

  #addressSpec(): string {
    this.#skipSpace();
    const local = this.rest.startsWith('"') ? this.#quotedString() : this.#dotAtom();
    if (local === '') throw new Error('mail: empty quoted string in addr-spec');
    if (!this.#consume('@')) throw new Error('mail: missing @ in addr-spec');
    this.#skipSpace();
    return `${local}@${this.rest.startsWith('[') ? this.#domainLiteral() : this.#dotAtom()}`;
  }

  #dotAtom(): string {
    const atom = this.#take(ATOM_START, 'mail: invalid string');
    if (/^\.|\.\.|\.$/.test(atom)) throw new Error('mail: misplaced dot in atom');
    return atom;
  }

  #domainLiteral(): string {
    const text = this.#take(DOMAIN_LITERAL_START, 'mail: invalid domain-literal').slice(1, -1);
    const isValid = text.startsWith('IPv6:') ? isIPv6(text.slice(5)) : isIPv4(text);
    if (!isValid) throw new Error('mail: invalid IP address in domain-literal');
    return `[${text}]`;
  }

  #phrase(): string {
    const words: string[] = [];
    let encoded = '';
    for (;;) {
      if (words.length > 0) this.skipComments();
      this.#skipSpace();
      const isQuoted = this.rest.startsWith('"');
      if (!isQuoted && !ATOM_START.test(this.rest)) break;
      const text = isQuoted ? this.#quotedString() : this.#take(ATOM_START, '');
      const word = isQuoted ? undefined : decodeWord(text);
      if (word !== undefined) {
        // Neighbouring encoded words belong together.
        encoded += word;
        continue;
      }
      if (encoded !== '') words.push(encoded);
      encoded = '';
      words.push(text);
    }
    if (encoded !== '') words.push(encoded);
    if (words.length === 0) throw new Error('mail: missing word in phrase: mail: invalid string');
    return words.join(' ');
  }

  #quotedString(): string {
    return this.#take(QUOTED_START, 'mail: invalid quoted-string').slice(1, -1).replace(/\\(.)/gsu, '$1');
  }

  /** Reads a comment in parentheses, which can hold other comments. */
  #comment(): string {
    let depth = 0;
    let text = '';
    for (let index = 0; index < this.rest.length; index++) {
      const char = this.rest[index];
      if (char === '\\' && index + 1 < this.rest.length) {
        text += this.rest[++index];
        continue;
      }
      if (char === '(' && depth++ === 0) continue;
      if (char === ')' && --depth === 0) {
        this.rest = this.rest.slice(index + 1);
        return text;
      }
      text += char;
    }
    throw new Error('mail: misformatted parenthetical comment');
  }

  #take(pattern: RegExp, problem: string): string {
    const [text] = pattern.exec(this.rest) ?? [];
    if (text === undefined) throw new Error(problem);
    this.rest = this.rest.slice(text.length);
    return text;
  }

  #consume(char: string): boolean {
    if (!this.rest.startsWith(char)) return false;
    this.rest = this.rest.slice(1);
    return true;
  }

  #skipSpace(): void {
    this.rest = this.rest.replace(/^[ \t]+/, '');
  }
}

const commentWords = (comment: string): string =>
  comment
    .split(/[ \t]+/)
    .filter((word) => word !== '')
    .map((word) => decodeWord(word) ?? word)
    .join(' ');

/** Decodes an encoded word of RFC 2047 such as `=?utf-8?q?J=C3=B6rg?=`; `undefined` for any other word. */
function decodeWord(word: string): string | undefined {
  const [, charset = '', encoding = '', text = ''] = /^=\?([^?]+)\?([BbQq])\?([^?]*)\?=$/.exec(word) ?? [];
  const bytes =
    encoding.toLowerCase() === 'b' ? base64Bytes(text) : encoding === '' ? undefined : qBytes(text);
  if (!bytes) return undefined;
  switch (charset.toLowerCase()) {
    case 'utf-8':
      return bytes.toString('utf8');
    case 'iso-8859-1':
      return bytes.toString('latin1');
    case 'us-ascii':
      return bytes.toString('latin1').replace(/[^\x00-\x7f]/g, '\ufffd');
    default:
      throw new Error(`charset not supported: ${JSON.stringify(charset.toLowerCase())}`);
  }
}

const base64Bytes = (text: string): Buffer | undefined =>
  text.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(text) ? Buffer.from(text, 'base64') : undefined;

function qBytes(text: string): Buffer | undefined {
  if (!/^(?:=[0-9A-Fa-f]{2}|[^=\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\uffff])*$/.test(text)) return undefined;
  const plain = text.replaceAll('_', ' ');
  return Buffer.from(
    plain.replace(/=(..)/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
    'latin1',
  );
}

/** Longest text in an encoded word, so that the whole word has at most 75 characters. */
const MAX_WORD = 75 - '=?UTF-8?q?'.length - '?='.length;

const encodeBase64 = (text: string): string =>
  inWords('b', text, Math.floor(MAX_WORD / 4) * 3, Buffer.byteLength, (part) =>
    Buffer.from(part).toString('base64'),
  );

const encodeQ = (text: string): string =>
  inWords('q', text, MAX_WORD, (char) => qEncoded(char).length, qEncoded);

const qEncoded = (text: string): string =>
  text.replace(/[^!-<>@-^`-~]+/gu, (part) =>
    part === ' '.repeat(part.length)
      ? '_'.repeat(part.length)
      : Array.from(Buffer.from(part), (byte) =>
          byte === 0x20 ? '_' : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`,
        ).join(''),
  );

/** Splits a text into encoded words without cutting a character in two. */
function inWords(
  encoding: 'b' | 'q',
  text: string,
  maxLength: number,
  lengthOf: (char: string) => number,
  encode: (text: string) => string,
): string {
  const parts = [''];
  let length = 0;
  for (const char of text) {
    length += lengthOf(char);
    if (length > maxLength) {
      parts.push('');
      length = lengthOf(char);
    }
    parts[parts.length - 1] += char;
  }
  return parts.map((part) => `=?utf-8?${encoding}?${encode(part)}?=`).join(' ');
}
