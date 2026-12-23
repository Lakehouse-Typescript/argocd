/** Writes mails with the bytes of the library gomail. */

/** The content of a mail. */
export interface Mail {
  from: string;
  to: readonly string[];
  subject: string;
  body: string;
  isHtml: boolean;
  date: Date;
}

const CRLF = '\r\n';
const MAX_LINE = 76;

/** The message for the DATA command, without the dots of the protocol. */
export function formatMail({ from, to, subject, body, isHtml, date }: Mail): string {
  return [
    'Mime-Version: 1.0',
    formatField('Date', [rfc1123(date)]),
    // The original has these three in a random order.
    formatField('From', [encodeHeader(from)]),
    formatField('To', to.map(encodeHeader)),
    formatField('Subject', [encodeHeader(subject)]),
    `Content-Type: ${isHtml ? 'text/html' : 'text/plain'}; charset=UTF-8`,
    'Content-Transfer-Encoding: quoted-printable',
    '',
    quotedPrintable(body),
  ].join(CRLF);
}

const rfc1123 = (date: Date): string => date.toUTCString().replace('GMT', '+0000');

/** Encodes a header with characters outside of ASCII as words of at most 75 characters (RFC 2047). */
export function encodeHeader(text: string): string {
  if (/^[\t\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let word = '';
  for (const character of text) {
    const encoded = /[!-<>@-^`-~]/.test(character)
      ? character
      : character === ' '
        ? '_'
        : hexBytes(character);
    if (word.length + encoded.length > 75 - '=?UTF-8?q??='.length) {
      words.push(word);
      word = '';
    }
    word += encoded;
  }
  return [...words, word].map((content) => `=?UTF-8?q?${content}?=`).join(' ');
}

const hexBytes = (text: string): string => [...Buffer.from(text)].map(hexByte).join('');

/** Writes a header field, folded at spaces where a line gets too long. */
function formatField(name: string, values: readonly string[]): string {
  let result = `${name}: `;
  let charactersLeft = MAX_LINE - result.length;
  for (const [index, value] of values.entries()) {
    if (charactersLeft < 1) {
      result += index === 0 ? `${CRLF} ` : `,${CRLF} `;
      charactersLeft = MAX_LINE - 1;
    } else if (index > 0) {
      result += ', ';
      charactersLeft -= 2;
    }
    let rest = value;
    while (rest.length > charactersLeft) {
      let space = charactersLeft > 0 ? rest.lastIndexOf(' ', charactersLeft - 1) : -1;
      if (space === -1) space = rest.indexOf(' ', MAX_LINE - 1);
      if (space === -1) {
        result += rest;
        rest = '';
      } else {
        result += `${rest.slice(0, space)}${CRLF} `;
        rest = rest.slice(space + 1);
      }
      charactersLeft = MAX_LINE - 1;
    }
    result += rest;
    charactersLeft -= rest.length;
  }
  return result;
}

/** Encodes text as quoted-printable (RFC 2045) with lines of at most 76 characters. */
export function quotedPrintable(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map(encodeLine)
    .join(CRLF);
}

function encodeLine(text: string): string {
  let result = '';
  let length = 0;
  const bytes = Buffer.from(text);
  for (const [index, byte] of bytes.entries()) {
    // A space at the end of a line gets lost unless it is encoded.
    const isSpace = (byte === 0x20 || byte === 0x09) && index < bytes.length - 1;
    const isPlain = isSpace || (byte >= 0x21 && byte <= 0x7e && byte !== 0x3d);
    const character = isPlain ? String.fromCharCode(byte) : hexByte(byte);
    if (length + character.length > MAX_LINE - 1) {
      result += `=${CRLF}`;
      length = 0;
    }
    result += character;
    length += character.length;
  }
  return result;
}

const hexByte = (byte: number): string => `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
