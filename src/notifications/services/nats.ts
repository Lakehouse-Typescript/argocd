/** Messages for a NATS server. The recipient is the subject. */
import { createPrivateKey, createPublicKey, type KeyObject, sign } from 'node:crypto';
import { ArgoError, errorMessage, wrapError } from '../../errors.ts';
import { hostname, parseUrl, type Url } from '../../gotemplate/url.ts';
import { decodeJson, flag, integer, mapOf, struct, text } from '../../settings/go-decode.ts';
import { systemCertificates } from '../../system-certificates.ts';
import { orderedJson } from '../go-types.ts';
import { LineConnection } from './connection.ts';
import { serviceFactory } from './service.ts';

const CONNECT_TIMEOUT_MS = 2000;
const DEFAULT_PORT = '4222';

const options = struct('services.NatsOptions', {
  url: text,
  headers: mapOf(text),
  nkey: text,
  username: text,
  password: text,
});

/** Publishes the message. */
export const nats = serviceFactory(options, (settings) => ({
  async send({ message = '' }, { recipient }, signal) {
    const { url = '', headers = new Map(), nkey, username, password } = settings;
    const login: Login = {
      ...(username && password ? { user: username, pass: password } : {}),
      ...(nkey ? { key: withPrefix('failed to create NKey from seed', () => readSeed(nkey)) } : {}),
    };
    let server: Server;
    try {
      server = await connectToAny(url, login, signal);
    } catch (error) {
      throw signal.aborted ? error : wrapError('failed to connect to NATS server', error);
    }
    try {
      withPrefix('failed to publish message to NATS', () => publish(server, recipient, headers, message));
      await server.connection.end();
    } finally {
      server.connection[Symbol.dispose]();
    }
  },
}));

const natsError = (reason: string): ArgoError => new ArgoError('UNAVAILABLE', `nats: ${reason}`);

function withPrefix<T>(context: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw wrapError(context, error);
  }
}

interface Login {
  user?: string;
  pass?: string;
  key?: Seed;
}

const serverInfo = struct('serverInfo', {
  headers: flag,
  max_payload: integer,
  tls_required: flag,
  tls_available: flag,
  nonce: text,
});

interface Server {
  connection: LineConnection;
  hasHeaders: boolean;
  maxPayload: number;
}

/** Tries the servers of a list separated by commas. */
async function connectToAny(list: string, login: Login, signal: AbortSignal): Promise<Server> {
  const names = list.split(',').map((name) => name.trim().replace(/\/$/, ''));
  const urls = names.filter((name) => name !== '').map(serverUrl);
  if (urls.length === 0) urls.push(serverUrl('nats://127.0.0.1'));
  const isSecure = urls.some(({ scheme }) => scheme === 'tls');
  let problem: unknown;
  // Not always the same server first, so that it does not get all the clients.
  const first = Math.floor(Math.random() * urls.length);
  for (const url of [...urls.slice(first), ...urls.slice(0, first)]) {
    try {
      return await connect(url, isSecure, login, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      problem = errorMessage(error).includes('ECONNREFUSED') ? undefined : error;
    }
  }
  throw problem ?? natsError('no servers available for connection');
}

function serverUrl(text: string): Url {
  const url = parseUrl(text.includes('://') ? text : `nats://${text}`);
  if (/^wss?$/.test(url.scheme)) {
    throw new ArgoError('UNIMPLEMENTED', 'nats: connections through WebSockets are not supported');
  }
  return url;
}

async function connect(url: Url, isSecure: boolean, login: Login, signal: AbortSignal): Promise<Server> {
  const host = hostname(url.host);
  const port = Number(/:(\d+)$/.exec(url.host)?.[1] ?? DEFAULT_PORT);
  const connection = await LineConnection.open({ host, port }, CONNECT_TIMEOUT_MS, signal);
  try {
    const [, json] = /^INFO\s+(.*)$/.exec(await connection.readLine()) ?? [];
    if (json === undefined) throw natsError('protocol exception, INFO not received');
    const info = decodeJson(json, serverInfo) ?? {};
    if (login.key && !info.nonce) throw natsError('nkeys not supported by the server');
    if (isSecure && !info.tls_required && !info.tls_available)
      throw natsError('secure connection not available');
    if (isSecure || info.tls_required) {
      await connection.secure(host, { ca: systemCertificates(), minVersion: 'TLSv1.2' });
    }
    const hasHeaders = info.headers ?? false;
    connection.write(
      `CONNECT ${orderedJson(connectOptions(url, isSecure, login, info.nonce ?? '', hasHeaders))}\r\nPING\r\n`,
    );
    const answer = await connection.readLine();
    if (answer.startsWith('-ERR'))
      throw natsError(
        answer
          .slice(4)
          .trim()
          .replace(/^'+|'+$/g, ''),
      );
    if (answer !== 'PONG') throw natsError(`expected 'PONG', got '${answer}'`);
    return { connection, hasHeaders, maxPayload: Number(info.max_payload ?? 0) };
  } catch (error) {
    connection[Symbol.dispose]();
    throw error;
  }
}

function connectOptions(
  { userinfo }: Url,
  isSecure: boolean,
  { user, pass, key }: Login,
  nonce: string,
  hasHeaders: boolean,
): object {
  // A login in the URL replaces the one of the settings. A name without a password is a token.
  const [name = '', password] = (userinfo ?? '').split(':', 2).map(decodeURIComponent);
  const isToken = userinfo !== undefined && password === undefined;
  const ownLogin = userinfo === undefined ? { user, pass } : isToken ? {} : { user: name, pass: password };
  const usesKey = userinfo === undefined && key !== undefined;
  return {
    verbose: false,
    pedantic: false,
    nkey: usesKey ? key.publicKey : undefined,
    sig: usesKey ? sign(null, Buffer.from(nonce), key.privateKey).toString('base64url') : undefined,
    user: ownLogin.user || undefined,
    pass: ownLogin.pass || undefined,
    auth_token: isToken ? name || undefined : undefined,
    tls_required: isSecure,
    name: '',
    lang: 'go',
    version: '1.43.0',
    protocol: 1,
    echo: true,
    headers: hasHeaders,
    no_responders: hasHeaders,
  };
}

function publish(
  { connection, hasHeaders, maxPayload }: Server,
  subject: string,
  headers: ReadonlyMap<string, string>,
  message: string,
): void {
  // The original does not look for spaces, which would change the meaning of the command.
  if (subject === '' || /\s/.test(subject)) throw natsError('invalid subject');
  const lines = [...headers]
    .filter(([name]) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => `${name}: ${value.replace(/[\r\n]/g, ' ').trim()}\r\n`);
  const head = headers.size > 0 ? `NATS/1.0\r\n${lines.join('')}\r\n` : '';
  if (head !== '' && !hasHeaders) throw natsError('headers not supported by this server');
  const headSize = Buffer.byteLength(head);
  const size = headSize + Buffer.byteLength(message);
  if (size > maxPayload) throw natsError('maximum payload exceeded');
  const command = head === '' ? `PUB ${subject} ${size}` : `HPUB ${subject} ${headSize} ${size}`;
  connection.write(`${command}\r\n${head}${message}\r\n`);
}

/** A key that NATS knows by its public part. */
interface Seed {
  publicKey: string;
  privateKey: KeyObject;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** What comes before the 32 bytes of an Ed25519 key in the format PKCS #8. */
const KEY_HEADER = Buffer.from('302e020100300506032b657004220420', 'hex');
const SEED_PREFIX = 18 << 3;
/** Kinds of public keys: server, cluster, operator, account and user. */
const PUBLIC_PREFIXES = [13, 2, 14, 0, 20].map((prefix) => prefix << 3);

const keyError = (reason: string): ArgoError => new ArgoError('CONFIG_INVALID', `nkeys: ${reason}`);

/** Reads a seed: a prefix for the kind of key, 32 bytes and a checksum in base32. */
function readSeed(text: string): Seed {
  const raw = decodeBase32(text);
  if (raw === undefined || raw.length < 4) throw keyError('invalid encoded key');
  const data = raw.subarray(0, -2);
  if (checksum(data) !== raw.readUInt16LE(raw.length - 2)) throw keyError('invalid checksum');
  const [first = 0, second = 0] = data;
  const prefix = ((first & 7) << 5) | ((second & 0xf8) >> 3);
  if ((first & 0xf8) !== SEED_PREFIX || !PUBLIC_PREFIXES.includes(prefix)) throw keyError('invalid seed');
  const seed = data.subarray(2);
  if (seed.length !== 32) throw keyError('invalid seed length');
  const privateKey = createPrivateKey({
    key: Buffer.concat([KEY_HEADER, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicBytes = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  const named = Buffer.concat([Buffer.from([prefix]), publicBytes]);
  const sum = Buffer.alloc(2);
  sum.writeUInt16LE(checksum(named));
  return { publicKey: encodeBase32(Buffer.concat([named, sum])), privateKey };
}

function decodeBase32(text: string): Buffer | undefined {
  const bytes: number[] = [];
  let bits = 0;
  let size = 0;
  for (const character of text) {
    const value = ALPHABET.indexOf(character);
    if (value === -1) return undefined;
    bits = ((bits << 5) | value) & 0xfff;
    size += 5;
    if (size >= 8) {
      size -= 8;
      bytes.push((bits >> size) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function encodeBase32(data: Buffer): string {
  let result = '';
  let bits = 0;
  let size = 0;
  for (const byte of data) {
    bits = ((bits << 8) | byte) & 0xfff;
    size += 8;
    for (; size >= 5; size -= 5) result += ALPHABET[(bits >> (size - 5)) & 31] ?? '';
  }
  return size === 0 ? result : result + (ALPHABET[(bits << (5 - size)) & 31] ?? '');
}

/** CRC-16/XMODEM */
function checksum(data: Buffer): number {
  let sum = 0;
  for (const byte of data) {
    sum ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) sum = ((sum << 1) ^ (sum & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return sum;
}
