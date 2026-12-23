/** The headers of messages that a proxy passes on. */
import type { IncomingMessage } from 'node:http';

/** Headers by their names in lower case. Values have one byte per character, as Node wants them. */
export type HeaderFields = Map<string, readonly string[]>;

/** These are about one connection, not about the message. */
const HOP_BY_HOP = [
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/** The headers of a message that are meant for its last receiver. */
export function endToEndHeaders({ headersDistinct }: IncomingMessage): HeaderFields {
  const named = (headersDistinct.connection ?? []).flatMap((value) => value.split(','));
  const dropped = new Set([...HOP_BY_HOP, ...named.map((name) => name.trim().toLowerCase())]);
  const fields: HeaderFields = new Map();
  for (const [name, values] of Object.entries(headersDistinct))
    if (values !== undefined && !dropped.has(name)) fields.set(name, values);
  return fields;
}

/** The value of a header that has other characters than ASCII, which are sent as UTF-8. */
export const headerValue = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');

/** Headers under the names that Go programs send, such as `X-Forwarded-For`. */
export const toHeaders = (fields: HeaderFields): Record<string, string | string[]> =>
  Object.fromEntries(
    [...fields].map(([name, [first = '', ...others]]) => [
      name.replace(/(?:^|-)[a-z]/g, (start) => start.toUpperCase()),
      // Node wants no list for some of those that can only have one value.
      others.length === 0 ? first : [first, ...others],
    ]),
  );
