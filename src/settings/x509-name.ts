/** The subject of a certificate as text, in the notation of the original. */
import type { X509Certificate } from 'node:crypto';

interface Element {
  readonly tag: number;
  readonly content: Buffer;
  /** Tag, length and content. */
  readonly bytes: Buffer;
}

/** Reads the DER elements that follow each other in some bytes. Node has checked them when it read the certificate. */
function elementsOf(bytes: Buffer): Element[] {
  const elements: Element[] = [];
  for (let at = 0; at + 2 <= bytes.length; ) {
    const first = bytes.readUInt8(at + 1);
    const size = first < 0x80 ? 0 : first & 0x7f;
    const start = at + 2 + size;
    if (size > 6 || start > bytes.length) break;
    const end = start + (size === 0 ? first : bytes.readUIntBE(at + 2, size));
    elements.push({
      tag: bytes.readUInt8(at),
      content: bytes.subarray(start, end),
      bytes: bytes.subarray(at, end),
    });
    at = end;
  }
  return elements;
}

function oidText(content: Buffer): string {
  const numbers: bigint[] = [];
  let number = 0n;
  for (const byte of content) {
    number = (number << 7n) | BigInt(byte & 0x7f);
    if (byte >= 0x80) continue;
    numbers.push(number);
    number = 0n;
  }
  const [first = 0n, ...rest] = numbers;
  const top = first < 80n ? first / 40n : 2n;
  return [top, first - top * 40n, ...rest].join('.');
}

/** The types of texts in ASN.1, with how to read them. */
const TEXT_DECODERS: ReadonlyMap<number, (content: Buffer) => string> = new Map([
  [0x0c, (content) => content.toString('utf8')],
  [0x12, (content) => content.toString('latin1')],
  [0x13, (content) => content.toString('latin1')],
  [0x14, (content) => content.toString('latin1')],
  [0x16, (content) => content.toString('latin1')],
  [0x1e, (content) => new TextDecoder('utf-16be').decode(content)],
]);

/** The well-known attributes in the order in which they are shown. */
const KNOWN: readonly (readonly [oid: string, name: string])[] = [
  ['2.5.4.5', 'SERIALNUMBER'],
  ['2.5.4.3', 'CN'],
  ['2.5.4.11', 'OU'],
  ['2.5.4.10', 'O'],
  ['2.5.4.17', 'POSTALCODE'],
  ['2.5.4.9', 'STREET'],
  ['2.5.4.7', 'L'],
  ['2.5.4.8', 'ST'],
  ['2.5.4.6', 'C'],
];
/** These have one value only: the last one counts. */
const SINGLE = new Set(['2.5.4.5', '2.5.4.3']);

const escaped = (text: string): string =>
  text
    .replace(/[,+"\\<>;]/g, '\\$&')
    .replace(/^[ #]/, '\\$&')
    .replace(/(?<=.) $/s, '\\ ');

/** The subject of a certificate, such as `CN=example.com,O=Example`. */
export function subjectOf(certificate: X509Certificate): string {
  const [body] = elementsOf(elementsOf(certificate.raw)[0]?.content ?? Buffer.alloc(0));
  const fields = elementsOf(body?.content ?? Buffer.alloc(0));
  // A version comes first when there is one; then serial number, algorithm, issuer, validity and subject.
  const subject = fields[fields[0]?.tag === 0xa0 ? 5 : 4];
  const known = new Map<string, string[]>(KNOWN.map(([oid]) => [oid, []]));
  const others: string[] = [];
  for (const set of elementsOf(subject?.content ?? Buffer.alloc(0))) {
    for (const attribute of elementsOf(set.content)) {
      const [type, value] = elementsOf(attribute.content);
      if (!type || !value) continue;
      const oid = oidText(type.content);
      const text = TEXT_DECODERS.get(value.tag)?.(value.content);
      const values = known.get(oid);
      if (values && text !== undefined) values.push(text);
      else if (!values)
        others.push(
          text === undefined ? `${oid}=#${value.bytes.toString('hex')}` : `${oid}=${escaped(text)}`,
        );
    }
  }
  const shown = KNOWN.flatMap(([oid, name]) => {
    const all = known.get(oid) ?? [];
    const values = SINGLE.has(oid) ? all.slice(-1).filter((value) => value !== '') : all;
    return values.length === 0 ? [] : [values.map((value) => `${name}=${escaped(value)}`).join('+')];
  });
  return [...shown, ...others.reverse()].join(',');
}
