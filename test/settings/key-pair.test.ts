/** Certificates that we create, read by Go; and pairs of certificate and key that do not belong together. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type CertificateOptions, generateSelfSigned, parseKeyPair } from '../../src/settings/key-pair.ts';
import { recorded } from '../auth/auth-world.ts';
import { outcome } from './recorded.ts';

const KEY_ENCIPHERMENT_AND_SIGNATURE = 5;
const CERTIFICATE_SIGNING = 32;
const SERVER_USAGE = 1;
const CLIENT_USAGE = 2;

const OPTIONS: CertificateOptions[] = [
  { hosts: ['localhost'], organization: 'Argo CD' },
  { hosts: ['argocd-server', 'argocd-server.argocd.svc', '127.0.0.1', '::1'], organization: 'Ärger & Söhne' },
  {
    hosts: ['2001:db8::ffff:10.0.0.1', '::ffff:10.0.0.1', '2001:db8:1:2:3:4:5:6', '::'],
    organization: 'Example',
  },
  { hosts: ['localhost', 'fe80::1%eth0'], organization: 'Example' },
  { hosts: ['example.com'], organization: 'Example', isCa: true, curve: 'P-256' },
  { hosts: ['example.com'], organization: 'Example', usage: 'client', curve: 'P-384' },
  {
    hosts: ['example.com'],
    organization: 'x'.repeat(300),
    curve: 'P-521',
    validForMs: 40 * 365 * 86_400_000,
  },
];

/** Go writes embedded IPv4 addresses in another way than people do. */
const WRITTEN_BY_GO = new Map([
  ['::ffff:10.0.0.1', '10.0.0.1'],
  ['2001:db8::ffff:10.0.0.1', '2001:db8::ffff:a00:1'],
]);

test('Go accepts the certificates that we create', async () => {
  const cases = await recorded('created-certificates', 'keyPair', () =>
    Promise.all(
      OPTIONS.map(async (options) => {
        const { certificate, privateKey } = await generateSelfSigned(options);
        return { Certificate: certificate, PrivateKey: privateKey, Host: options.hosts[0] };
      }),
    ),
  );
  for (const [index, options] of OPTIONS.entries()) {
    const { hosts, organization, isCa = false, usage, curve, validForMs = 365 * 86_400_000 } = options;
    const { error, result } = cases[index]?.answer ?? {};
    assert.equal(error, undefined);
    // Not an address for Go because of its zone.
    const isAddress = (host: string): boolean => /^[\d.]+$|:/.test(host) && !host.includes('%');
    const { ips, ...others } = result as { ips: string[] };
    assert.deepEqual(
      ips,
      hosts.filter(isAddress).map((host) => WRITTEN_BY_GO.get(host) ?? host),
    );
    const names = hosts.filter((host) => !isAddress(host));
    assert.deepEqual(others, {
      names: names.length > 0 ? names : null,
      organization: [organization],
      isCa,
      usage: [usage === 'client' ? CLIENT_USAGE : SERVER_USAGE],
      keyUsage: KEY_ENCIPHERMENT_AND_SIGNATURE + (isCa ? CERTIFICATE_SIGNING : 0),
      algorithm: curve ? 'ECDSA-SHA256' : 'SHA256-RSA',
      seconds: validForMs / 1000,
      extensions: isCa ? 5 : 4,
    });
  }
});

test('pairs that do not belong together are refused with the messages of Go', async () => {
  const cases = await recorded('key-pairs', 'keyPair', async () => {
    const names = { hosts: ['localhost'], organization: 'Example' };
    const [first, second, elliptic] = await Promise.all([
      generateSelfSigned(names),
      generateSelfSigned(names),
      generateSelfSigned({ ...names, curve: 'P-256' }),
    ]);
    const parameters = '-----BEGIN EC PARAMETERS-----\nBggqhkjOPQMBBw==\n-----END EC PARAMETERS-----\n';
    const broken = (type: string): string => `-----BEGIN ${type}-----\nAAAA\n-----END ${type}-----\n`;
    const pairs = [
      [first.certificate, first.privateKey],
      [first.certificate + second.certificate, first.privateKey],
      [second.certificate + first.certificate, first.privateKey],
      [`text\n${first.certificate}more`, `text\n${first.privateKey}`],
      [elliptic.certificate, parameters + elliptic.privateKey],
      [parameters + elliptic.certificate, elliptic.privateKey],
      [first.certificate, second.privateKey],
      [first.certificate, elliptic.privateKey],
      [elliptic.certificate, first.privateKey],
      [first.privateKey, first.certificate],
      [first.certificate, first.certificate],
      [first.certificate, parameters],
      [parameters, first.privateKey],
      ['', ''],
      ['nothing', first.privateKey],
      [first.certificate, 'nothing'],
      [broken('CERTIFICATE'), first.privateKey],
      [first.certificate, broken('RSA PRIVATE KEY')],
      [first.certificate, broken('PRIVATE KEY')],
    ];
    return pairs.map(([Certificate, PrivateKey]) => ({ Certificate, PrivateKey, Host: 'localhost' }));
  });
  for (const { input, answer } of cases) {
    const [, message] = outcome(() => parseKeyPair(input.Certificate ?? '', input.PrivateKey ?? ''));
    // What exactly is wrong with the bytes is told by OpenSSL here.
    const known = (answer.error ?? '').replace(
      /^(x509: malformed certificate|tls: failed to parse private key).*/s,
      (_, text: string) => (text.startsWith('x509') ? 'tls: failed to parse certificate' : text),
    );
    assert.equal(message, known, JSON.stringify(input));
  }
});

test('a certificate needs a host and an organization', async () => {
  const create = (hosts: string[], organization: string) => generateSelfSigned({ hosts, organization });
  await assert.rejects(create([], 'Example'), { message: 'hosts not supplied' });
  await assert.rejects(create(['localhost'], ''), { message: 'organization not supplied' });
});
