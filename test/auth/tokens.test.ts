/** Tokens of a provider, good ones and all kinds of bad ones, checked by our code and by the original. */
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import type { JsonObject } from '../../src/json/index.ts';
import { generateSelfSigned } from '../../src/settings/key-pair.ts';
import { Random, SEED } from '../support/conformance.ts';
import { compareScenarios, type Scenario, type Step } from './auth-world.ts';
import {
  createKey,
  createToken,
  jsonAnswer,
  publicJwk,
  type SigningKey,
  scriptOf,
  signBytes,
  thumbprint,
} from './test-provider.ts';

const random = new Random(SEED);

const ISSUER = 'https://idp.example.com';
const FAR = 4_102_444_800;
const SECRET = { 'server.secretkey': 'a key for tests' };
const GOOD: JsonObject = { iss: ISSUER, sub: 'user-1', aud: 'argo', exp: FAR, iat: 1_600_000_000 };

const encode = (text: string): string => Buffer.from(text).toString('base64url');

/** Signs a payload that may be no JSON at all. */
function rawToken(header: string, payload: string, key: SigningKey): string {
  const text = `${encode(header)}.${encode(payload)}`;
  return `${text}.${signBytes(text, key).toString('base64url')}`;
}

const check = (token: string): Step => ({ Op: 'check', Token: token });

/** One provider for many tokens. Its keys get asked for whenever a signature is wrong. */
function scenario(
  steps: Step[],
  keys: readonly JsonObject[] | string,
  config = '',
  discovery: JsonObject = {},
  issuer = ISSUER,
): Scenario {
  const script = scriptOf(issuer, typeof keys === 'string' ? [] : keys, discovery);
  if (typeof keys === 'string') script[`GET ${issuer}/keys`] = [jsonAnswer(keys)];
  const oidc = `name: Example\nissuer: ${issuer}\nclientID: argo\nclientSecret: x\n${config}`;
  return {
    World: { Data: { url: 'https://argocd.example.com', 'oidc.config': oidc }, Secret: SECRET },
    HTTP: script,
    BaseHRef: '/',
    Steps: steps,
  };
}

const CLAIMS: unknown[] = [
  GOOD,
  { ...GOOD, aud: ['a', 'argo'] },
  { ...GOOD, aud: ['a', 'b"'] },
  { ...GOOD, aud: 'other' },
  { ...GOOD, aud: [] },
  { ...GOOD, aud: null },
  { ...GOOD, aud: 5 },
  { ...GOOD, aud: ['argo', 5] },
  { ...GOOD, aud: undefined },
  { ...GOOD, aud: '' },
  { ...GOOD, iss: `${ISSUER}/` },
  { ...GOOD, iss: undefined },
  { ...GOOD, iss: 5 },
  { ...GOOD, sub: 5 },
  { ...GOOD, sub: null },
  { ...GOOD, exp: 1_600_000_100 },
  { ...GOOD, exp: 1_600_000_100.5 },
  { ...GOOD, exp: 0 },
  { ...GOOD, exp: undefined },
  { ...GOOD, exp: null },
  { ...GOOD, exp: String(FAR) },
  { ...GOOD, exp: '1600000100' },
  { ...GOOD, exp: 'never' },
  { ...GOOD, exp: '' },
  { ...GOOD, exp: `${FAR}.7` },
  { ...GOOD, exp: '4.1e9' },
  { ...GOOD, exp: true },
  { ...GOOD, exp: -5 },
  { ...GOOD, nbf: 1_600_000_000 },
  { ...GOOD, nbf: FAR },
  { ...GOOD, nbf: null },
  { ...GOOD, nbf: 'x' },
  { ...GOOD, iat: 'x' },
  { ...GOOD, iat: null },
  { ...GOOD, nonce: 5 },
  { ...GOOD, at_hash: 'hash' },
  { ...GOOD, at_hash: {} },
  { ...GOOD, _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'https://x' } } },
  { ...GOOD, _claim_names: { groups: 'src1' } },
  { ...GOOD, _claim_names: { groups: '' }, _claim_sources: {} },
  { ...GOOD, _claim_names: 5 },
  { ...GOOD, _claim_names: { groups: null }, _claim_sources: { src1: {} } },
  { ...GOOD, _claim_sources: { src1: 5 } },
  { ...GOOD, ISS: 'https://evil.example.com' },
  { ...GOOD, Aud: 'other' },
  { ...GOOD, aud: 'other', exp: 1 },
  { ...GOOD, aud: undefined, exp: 1 },
  { ...GOOD, number: 1e21, big: 2 ** 70, text: 'ä\u2028<>' },
  {},
  [],
  'text',
  5,
  null,
];

const PAYLOADS = [
  '',
  '{',
  '{"aud":"argo"',
  '{"aud":"argo"} x',
  '{"aud":"argo","aud":"b"}',
  '\u0000',
  '{"a":1,}',
];

const HEADERS: JsonObject[] = [
  { alg: 'none' },
  { alg: 'HS256' },
  { alg: 'RS384' },
  { alg: 'PS256' },
  { alg: 'ES256' },
  { alg: 'rs256' },
  { alg: '' },
  { alg: 5 },
  { alg: null },
  { alg: undefined },
  { kid: 'other' },
  { kid: '' },
  { kid: undefined },
  { kid: null },
  { kid: 5 },
  { typ: 'other' },
  { typ: 5 },
  { crit: ['exp'], exp: 5 },
  { crit: [] },
  { crit: 'x' },
  { crit: ['b64'], b64: true },
  { b64: true },
  { jku: 'https://evil.example.com/keys', x5u: 'https://evil.example.com' },
];

function badlyFormed(key: SigningKey): string[] {
  const good = createToken(GOOD, key);
  const [header = '', payload = '', signature = ''] = good.split('.');
  return [
    '',
    'x',
    'a.b',
    '..',
    `${header}.${payload}`,
    `${header}.${payload}.`,
    `.${payload}.${signature}`,
    `${good}.x`,
    `${good}=`,
    ` ${good}`,
    `${good}\n`,
    `${header}.${payload}=.${signature}`,
    `${header}.${payload}!.${signature}`,
    `${header}=.${payload}.${signature}`,
    `${header}.${payload}.${signature.slice(0, -4)}`,
    `${header}.${payload}.${signature.slice(0, -1)}`,
    `${header}.${payload}.AAAA${signature.slice(4)}`,
    `${header}.${encode(JSON.stringify({ ...GOOD, sub: 'admin' }))}.${signature}`,
    `${header.slice(0, 5)}.${payload}.${signature}`,
    `${encode('{"alg":"RS256"')}.${payload}.${signature}`,
    `${encode('[]')}.${payload}.${signature}`,
    ...PAYLOADS.map((text) => rawToken(`{"alg":"RS256","kid":"${key.id}"}`, text, key)),
  ];
}

const CONFIGS = [
  '',
  'skipAudienceCheckWhenTokenHasNoAudience: true\n',
  'allowedAudiences: [x, argo, other]\n',
  'allowedAudiences: [x, "y\\"z"]\nskipAudienceCheckWhenTokenHasNoAudience: true\n',
];

test('claims, headers and forms of tokens are judged like in the original', async () => {
  await compareScenarios('tokens', () => {
    const key = createKey('k1');
    const jwks = [publicJwk(key)];
    const claims = CLAIMS.map((value) => check(createToken(value, key)));
    return [
      ...CONFIGS.map((config) => scenario(claims, jwks, config)),
      scenario(
        HEADERS.map((header) => check(createToken(GOOD, key, header))),
        jwks,
      ),
      scenario(badlyFormed(key).map(check), jwks),
      scenario(
        ['https://accounts.google.com', 'accounts.google.com', 'http://accounts.google.com'].map((iss) =>
          check(createToken({ ...GOOD, iss }, key)),
        ),
        jwks,
        '',
        {},
        'https://accounts.google.com',
      ),
    ];
  });
});

const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];

test('all algorithms work, but only with their kind of key and when the provider offers them', async () => {
  await compareScenarios('algorithms', () => {
    const keys = ALGORITHMS.map((algorithm) => createKey(algorithm, algorithm));
    const steps = keys.flatMap((key) => [
      check(createToken(GOOD, key)),
      ...ALGORITHMS.map((alg) => check(createToken(GOOD, key, { alg }))),
      ...ALGORITHMS.map((alg) => check(createToken(GOOD, key, { alg, kid: undefined }))),
    ]);
    const jwks = keys.map((key) => publicJwk(key));
    const offers: unknown[] = [
      ALGORITHMS,
      ['none', 'HS256', 'ES256', 'EdDSA'],
      ['none', 'HS256', 'ES256K'],
      [],
      null,
      undefined,
    ];
    return offers.map((offered) =>
      scenario(steps, jwks, '', { id_token_signing_alg_values_supported: offered }),
    );
  });
});

/** Sets of keys in which something is odd; the last key of each is the good one. */
function oddKeySets(good: SigningKey): (JsonObject[] | string)[] {
  const jwk = publicJwk(good);
  const ec = publicJwk(createKey('ec', 'ES256'));
  const ed = publicJwk(createKey('ed', 'EdDSA'));
  const other = publicJwk(createKey('k1'));
  const { x, y } = ec;
  const zeros = Buffer.alloc(32).toString('base64url');
  const weak = Buffer.from('ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'hex');
  const odd: JsonObject[] = [
    {},
    { kty: 'x' },
    { kty: 5 },
    { ...ec, alg: 'ES256K', crv: 'secp256k1' },
    { ...ec, crv: 'secp256k1' },
    { ...ec, alg: '', crv: 'P-384' },
    { ...ec, x: y, y: x },
    { ...ec, x: `AAAA${String(x)}` },
    { ...ec, x: undefined },
    { ...ec, x: '!' },
    { ...ec, x: 5 },
    { ...ec, use: 'enc' },
    { ...ed, x: zeros },
    { ...ed, x: weak.toString('base64url') },
    { ...ed, x: 'AAAA' },
    { ...ed, x: undefined },
    { ...ed, crv: 'X25519' },
    { ...ed, crv: 'Ed448' },
    { ...other, n: undefined },
    { ...other, e: undefined },
    { ...other, e: '' },
    { ...other, e: 'AQ' },
    { ...other, e: 'Ag' },
    { ...other, e: 'AQAAAAAAAAAB' },
    { ...other, e: 'AQAAAAAB' },
    { ...other, n: '' },
    { ...other, n: 'AQAB' },
    { ...other, n: Buffer.alloc(513, 255).toString('base64url') },
    { ...other, alg: 'RSA-OAEP' },
    { ...other, alg: 5 },
    { ...other, kid: 5 },
    { kty: 'oct', k: 'AAAA', kid: 'k1', alg: 'HS256' },
    { kty: 'oct', k: 'AAAA', kid: 'k1' },
    { kty: 'oct', kid: 'k1' },
    { ...other, x5c: ['AAAA'] },
    { ...other, x5c: 5 },
    { ...other, x5t: 'AAAA' },
  ];
  return [
    [],
    '{"keys":null}',
    '{}',
    '[]',
    '{"keys":5}',
    '{"keys":[5]}',
    '{"keys":[null]}',
    'broken',
    [{ ...jwk, alg: undefined }],
    [{ ...jwk, alg: 'RS512' }],
    [{ ...jwk, kid: undefined }],
    [{ ...jwk, KID: 'x' }],
    [other, jwk],
    ...odd.map((first) => [first, jwk]),
  ];
}

async function certifiedKey(): Promise<{ key: SigningKey; certificate: X509Certificate }> {
  const { certificate, privateKey: pem } = await generateSelfSigned({
    hosts: ['idp.example.com'],
    organization: 'Example',
  });
  const key = {
    id: 'c',
    algorithm: 'RS256',
    privateKey: createPrivateKey(pem),
    publicKey: createPublicKey(pem),
  };
  return { key, certificate: new X509Certificate(certificate) };
}

test('odd and broken key sets are treated like in the original', async () => {
  await compareScenarios('key-sets', async () => {
    const key = createKey('k1');
    const small = createKey('small', 'RS256', 1024);
    const steps = [check(createToken(GOOD, key)), check(createToken(GOOD, key, { kid: undefined }))];
    const own = await certifiedKey();
    const foreign = await certifiedKey();
    const jwk = publicJwk(own.key);
    const x5c = [own.certificate.raw.toString('base64')];
    const sha1 = thumbprint(own.certificate, 'sha1');
    const sha256 = thumbprint(own.certificate, 'sha256');
    const hex = (text: string): string =>
      Buffer.from(Buffer.from(text, 'base64url').toString('hex')).toString('base64url');
    const withCertificates: JsonObject[] = [
      { ...jwk, x5c },
      { ...jwk, x5c: [foreign.certificate.raw.toString('base64')] },
      { ...jwk, x5c, x5t: sha1, 'x5t#S256': sha256 },
      { ...jwk, x5c, x5t: hex(sha1), 'x5t#S256': hex(sha256) },
      { ...jwk, x5c, x5t: thumbprint(foreign.certificate, 'sha1') },
      { ...jwk, x5c, 'x5t#S256': thumbprint(foreign.certificate, 'sha256') },
      { ...jwk, x5t: sha1 },
      { ...jwk, 'x5t#S256': sha1 },
    ];
    return [
      ...oddKeySets(key).map((keys) => scenario(steps, keys)),
      ...withCertificates.map((item) => scenario([check(createToken(GOOD, own.key))], [item])),
      scenario([check(createToken(GOOD, small))], [publicJwk(small)]),
    ];
  });
});

test('new keys are found, and broken providers are reported like in the original', async () => {
  await compareScenarios('rotation', () => {
    const [before, after] = [createKey('k1'), createKey('k2')];
    const steps = [before, after, before, after, after].map((key) => check(createToken(GOOD, key)));
    const [oldSet, newSet] = [before, after].map((key) => jsonAnswer({ keys: [publicJwk(key)] }));
    assert.ok(oldSet && newSet);
    const usual = scenario(steps, [publicJwk(before)]);
    const discoveryUrl = `GET ${ISSUER}/.well-known/openid-configuration`;
    const [discovery] = usual.HTTP?.[discoveryUrl] ?? [];
    assert.ok(discovery);
    const moved = { ...discovery, Body: discovery.Body.replace(`${ISSUER}/keys`, `${ISSUER}/keys2`) };
    const down = { Status: 503, Headers: { 'Content-Type': 'text/html' }, Body: '<p>down</p>' };
    const answers = [
      jsonAnswer('{"issuer":"https://other.example.com"}'),
      jsonAnswer('{"issuer":5}'),
      jsonAnswer('{'),
      jsonAnswer('null'),
      { Status: 200, Headers: { 'Content-Type': 'text/html' }, Body: '<p>login</p>' },
      { Status: 302, Headers: { Location: '/x' }, Body: '' },
      down,
    ];
    return [
      { ...usual, HTTP: { ...usual.HTTP, [`GET ${ISSUER}/keys`]: [oldSet, newSet] } },
      { ...usual, HTTP: { ...usual.HTTP, [`GET ${ISSUER}/keys`]: [oldSet, down, newSet] } },
      {
        ...usual,
        HTTP: { ...usual.HTTP, [discoveryUrl]: [discovery, moved], [`GET ${ISSUER}/keys2`]: [newSet] },
      },
      { ...usual, HTTP: { ...usual.HTTP, [discoveryUrl]: [down, discovery] } },
      ...answers.map((answer) => ({ ...usual, HTTP: { ...usual.HTTP, [discoveryUrl]: [answer] } })),
      ...answers.map((answer) => ({ ...usual, HTTP: { ...usual.HTTP, [`GET ${ISSUER}/keys`]: [answer] } })),
      scenario(steps.slice(0, 1), [publicJwk(before)], '', { jwks_uri: undefined }),
      scenario(steps.slice(0, 1), [publicJwk(before)], '', { jwks_uri: 'ftp://x' }),
    ];
  });
});

test('random changes of good tokens are never accepted', async () => {
  await compareScenarios('changed-tokens', () => {
    const keys = ['RS256', 'PS256', 'ES256', 'EdDSA'].map((algorithm) => createKey(algorithm, algorithm));
    const steps = Array.from({ length: 300 }, () => {
      const token = createToken(GOOD, random.pick(keys));
      const at = random.int(token.length);
      const char = random.pick([...'AZaz09-_.=']);
      return check(token.slice(0, at) + char + token.slice(at + 1));
    });
    const jwks = keys.map((key) => publicJwk(key));
    const offered = keys.map(({ algorithm }) => algorithm);
    return [scenario(steps, jwks, '', { id_token_signing_alg_values_supported: offered })];
  });
});
