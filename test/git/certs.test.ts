/** Compares the trust settings with `util/cert`. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { errorMessage } from '../../src/errors.ts';
import {
  certificateBundleFor,
  certificatesFor,
  decodeCertificate,
  isValidHostname,
  matchHostname,
  parseSshKnownHosts,
  parseTlsCertificates,
  splitKnownHostsEntry,
  sshFingerprint,
  writeTrustData,
} from '../../src/git/certs.ts';
import { originalAnswers } from '../support/conformance.ts';
import { temporaryDirectory } from './support.ts';

const ORACLE = '/opt/oracle/bin/oracle-repo';
const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'git');
const certificates = readFileSync(join(FIXTURES, 'certificates.pem'), 'utf8');
const knownHosts = readFileSync(join(FIXTURES, 'ssh_known_hosts'), 'utf8');

/** Runs both implementations over the same inputs and compares results and errors. */
function compare<T>(name: string, op: string, inputs: readonly T[], run: (input: T) => unknown): void {
  test(name, () => {
    const answers = originalAnswers(
      `git/${name}`,
      inputs.map((p) => ({ op, p })),
      ORACLE,
    );
    for (const [index, input] of inputs.entries()) {
      const answer = answers[index];
      let result: unknown;
      let error = '';
      try {
        result = run(input);
      } catch (thrown) {
        error = errorMessage(thrown);
      }
      assert.equal(error, answer?.error ?? '', JSON.stringify(input).slice(0, 200));
      if (error === '') assert.deepEqual(result, answer?.result ?? [], JSON.stringify(input).slice(0, 200));
    }
  });
}

compare(
  'hostnames',
  'cert.hostname',
  [
    'localhost',
    'localhost.localdomain',
    'foo.example.com',
    'argocd-server.svc.kubernetes.local',
    'localhost.',
    'github.com.',
    'foo_bar.example.com',
    '_svc.example.com',
    '_svc.example_.com',
    '_.example.com',
    'localhost..',
    'localhost..localdomain',
    '.localhost',
    'local_host',
    'localhost.local_domain',
    '',
    '::1',
    'fe80::1%eth0',
    '10.0.0.1',
    'a/b',
    '../etc/passwd',
    `${'a'.repeat(63)}.example.com`,
    `${'a'.repeat(64)}.example.com`,
    'foo.example.com\n',
    '-a.example.com',
    'a-.example.com',
  ],
  (host) => [isValidHostname(host), isValidHostname(host, true)],
);

const line = 'x'.repeat(64);
compare(
  'certificates',
  'cert.tls',
  [
    '',
    'no certificate\n',
    certificates,
    `text before\n${certificates}text after`,
    certificates.replaceAll('\n', '\r\n'),
    certificates.trimEnd(),
    certificates.slice(0, 200),
    ` ${certificates}`,
    `-----BEGIN CERTIFICATE-----\n${`${line}\n`.repeat(126)}-----END CERTIFICATE-----\n`,
    `-----BEGIN CERTIFICATE-----\n${`${line}\n`.repeat(127)}-----END CERTIFICATE-----\n`,
    '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----\n'.repeat(256),
    '-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----\n'.repeat(257),
  ],
  parseTlsCertificates,
);

compare(
  'known-hosts',
  'cert.ssh',
  [
    '',
    knownHosts,
    '# comment only\n\n',
    'a b\nexample.com ssh-rsa AAAA\n  example.org ssh-rsa BBBB comment  \r\n',
    '#example.com ssh-rsa AAAA\n',
    'example.com ssh-rsa AAAA\n'.repeat(256),
    'example.com ssh-rsa AAAA\n'.repeat(257),
  ],
  parseSshKnownHosts,
);

const keys = parseSshKnownHosts(knownHosts).map((entry) => {
  const { subType, data } = splitKnownHostsEntry(entry);
  return `${subType} ${data}`;
});
compare(
  'fingerprints',
  'cert.fingerprint',
  [
    ...keys,
    ...keys.map((key) => `${key} comment`),
    '',
    'ssh-rsa AAAA',
    keys[0]?.replace('ssh-rsa', 'ssh-dss') ?? '',
  ],
  sshFingerprint,
);

const patterns = [
  '',
  '*',
  '*.example.com',
  'foo.*',
  'foo.*.com',
  'fo?.example.com',
  'foo?.example.com',
  'bar.example.com',
  '*.otherexample.com',
  '[f]oo.example.com',
  '[foo.example.com]:22',
  '[*',
  '\\',
  'foo\\.example.com',
];
compare(
  'host-patterns',
  'cert.match',
  ['foo.example.com', '[foo.example.com]:22', ''].flatMap((host) =>
    patterns.map((pattern) => [host, pattern]),
  ),
  ([host = '', pattern = '']) => matchHostname(host, pattern),
);

test('decodeCertificate', () => {
  const [first = '', second = ''] = parseTlsCertificates(certificates);
  assert.match(decodeCertificate(first).subject, /CN=foo\.example\.com/);
  assert.match(decodeCertificate(second).subject, /CN=bar\.example\.com/);
  assert.throws(() => decodeCertificate(first.replace('MII', 'XXX')), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => decodeCertificate('nothing'), { message: 'could not decode PEM data from input' });
});

test('certificates of a host', async () => {
  const [first = ''] = parseTlsCertificates(certificates);
  const trust = await writeTrustData(temporaryDirectory(), {
    tlsCertificates: { 'example.com': certificates, 'broken.example.com': 'foobar', '10.0.0.1': first },
    knownHosts,
  });
  assert.equal(readFileSync(trust.knownHostsFile, 'utf8'), knownHosts);
  assert.equal(await certificatesFor('example.com', trust), certificates);
  assert.equal(await certificatesFor('example.com:8443', trust), certificates);
  assert.equal(await certificatesFor('example.org', trust), undefined);
  assert.equal(await certificatesFor('../ssh/ssh_known_hosts', trust), undefined);
  await assert.rejects(certificatesFor('broken.example.com', trust), {
    message: 'no certificates found in existing file',
  });
  const bundle = (url: string): Promise<string> => certificateBundleFor(url, trust);
  assert.equal(await bundle('https://example.com/repo.git'), join(trust.tlsDirectory, 'example.com'));
  assert.equal(await bundle('https://user:pw@10.0.0.1:8443/repo.git'), join(trust.tlsDirectory, '10.0.0.1'));
  assert.equal(await bundle('example.com/chart'), join(trust.tlsDirectory, 'example.com'));
  for (const url of ['https://broken.example.com/a', 'git@example.com:a/b', 'https://../a', '']) {
    assert.equal(await bundle(url), '', url);
  }
  writeFileSync(join(trust.tlsDirectory, 'empty.example.com'), '');
  assert.equal(await bundle('https://empty.example.com/a'), '');
  await assert.rejects(writeTrustData(temporaryDirectory(), { tlsCertificates: { '../evil': first } }), {
    code: 'CONFIG_INVALID',
  });
});
