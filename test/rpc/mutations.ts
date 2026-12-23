/** Damages messages, for the tests of the codec. */
import type { Random } from '../support/conformance.ts';

/** Changes a few bytes of a message. Every answer to the result is right as long as the original agrees. */
export function damageBytes(random: Random, wire: Buffer): Buffer {
  let bytes = Buffer.from(wire);
  for (let i = random.int(3); i >= 0 && bytes.length > 0; i--) {
    // The first bytes matter most.
    const at = random.int(random.chance(0.5) ? Math.min(20, bytes.length) : bytes.length);
    const before = bytes.subarray(0, at);
    switch (random.int(6)) {
      case 0:
        bytes[at] = random.int(256);
        break;
      case 1:
        bytes = Buffer.from(before);
        break;
      case 2:
        bytes[at] = (bytes[at] ?? 0) ^ (1 << random.int(8));
        break;
      case 3:
        bytes = Buffer.concat([before, Buffer.of(random.int(256)), bytes.subarray(at)]);
        break;
      case 4:
        bytes = Buffer.concat([bytes, wire]);
        break;
      default:
        bytes = Buffer.concat([before, Buffer.alloc(random.int(12), 0xff), bytes.subarray(at + 1)]);
    }
  }
  return bytes;
}

const VALUES = [
  ...['null', '5', '-3', '1.5', '1e2', '99999999999', '18446744073709551616', 'true', '[]', '{}', '[1,300]'],
  ...['"x"', '[1,null,"a"]', '{"a":1}', '{"a":null}', '"\\ud800x\\u00e9"', '"YWI="', '"YW"', '"Y=Wa"'],
  ...['"2024-01-01T00:00:00Z"', '"2024-13-01T00:00:00Z"'],
];
const TOKENS = ['', '"', '{', '}', ',', ':', '\\', '\n', ' ', 'n', '0', ']', '-'];
/** A JSON value that is neither an object nor an array. */
const SCALAR = /^(?:"(?:[^"\\]|\\.)*"|[-0-9.eE+]+|true|false|null)/;

/** Changes a few values, names or characters of a JSON text. */
export function damageJson(random: Random, json: string): string {
  const values = [...json.matchAll(/":/g)].map(({ index }) => index + 2);
  let text = json;
  for (let i = random.int(3); i >= 0 && values.length > 0; i--) {
    const at = random.pick(values);
    const name = text.lastIndexOf('"', at - 3);
    const value = random.pick(VALUES);
    const anywhere = random.int(text.length);
    switch (random.int(7)) {
      case 0:
      case 1:
        text = text.slice(0, at) + text.slice(at).replace(SCALAR, () => value);
        break;
      case 2:
        text = text.slice(0, name) + text.slice(name, at).toUpperCase() + text.slice(at);
        break;
      case 3:
        text = `${text.slice(0, at)}${value},${text.slice(name)}`;
        break;
      case 4:
        text = text.slice(0, anywhere) + random.pick(TOKENS) + text.slice(anywhere + random.int(2));
        break;
      case 5:
        text = text.slice(0, anywhere);
        break;
      default:
        text = value;
    }
  }
  return text;
}
