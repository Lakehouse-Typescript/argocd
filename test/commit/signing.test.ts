import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CommitServer, commitMetrics, commitServerOptionsFromEnv } from '../../src/commit/index.ts';
import {
  importedFingerprint,
  importSigningKey,
  isSignedWith,
  parseSigningIds,
  parseSigningKeygrips,
  type SigningKeyOptions,
} from '../../src/commit/signing.ts';
import { createLogger, silentLogger } from '../../src/log.ts';
import { MetricsRegistry } from '../../src/metrics/registry.ts';
import { command, temporaryDirectory } from '../git/support.ts';
import { importStream, Remote, requestFor } from './remote.ts';

const PASSPHRASE = 's3cret';

/** A keyring in a directory with a short name, because the path of the agent's socket has a limit. */
function gnupgHome(): string {
  const directory = mkdtempSync('/tmp/argocd-gpg-');
  chmodSync(directory, 0o700);
  // Fail signing immediately if the cached passphrase is wrong instead of prompting on the desktop.
  writeFileSync(join(directory, 'gpg.conf'), 'pinentry-mode error\n');
  after(() => {
    command('/', 'gpgconf', ['--homedir', directory, '--kill', 'all']);
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

/** Creates a key and returns options to import it. */
function newKey(usage: {
  key: string;
  subkey?: string;
  passphrase?: string;
}): SigningKeyOptions & { home: string } {
  const { key, subkey, passphrase = '' } = usage;
  const home = gnupgHome();
  const lines = [
    passphrase ? '' : '%no-protection',
    `Key-Type: EDDSA\nKey-Curve: ed25519\nKey-Usage: ${key}`,
    subkey
      ? `Subkey-${subkey === 'encrypt' ? 'Type: ECDH\nSubkey-Curve: cv25519' : 'Type: EDDSA\nSubkey-Curve: ed25519'}\nSubkey-Usage: ${subkey}`
      : '',
    'Name-Real: Argo CD Test\nName-Email: test@example.com\nExpire-Date: 0',
    passphrase ? `Passphrase: ${passphrase}` : '',
    '%commit\n',
  ];
  const gpg = (args: string[], input = ''): string =>
    command(home, 'gpg', ['--batch', '--pinentry-mode', 'loopback', '--passphrase', passphrase, ...args], {
      env: { GNUPGHOME: home },
      input,
    });
  // Makes the keys weak, so that the tests need not wait for them.
  writeFileSync(join(home, 'gpg-agent.conf'), 's2k-count 65536\n');
  gpg(['--gen-key'], lines.filter(Boolean).join('\n'));
  const keyFile = join(home, 'signingKey');
  writeFileSync(keyFile, gpg(['--armor', '--export-secret-keys']));
  writeFileSync(join(home, 'publicKey'), gpg(['--armor', '--export']));
  if (!passphrase) return { home, keyFile, gpgHome: gnupgHome() };
  const passphraseFile = join(home, 'passphrase');
  // Editors like to add a line break.
  writeFileSync(passphraseFile, `${passphrase}\n`);
  return { home, keyFile, passphraseFile, gpgHome: gnupgHome() };
}

const importKey = async (options: SigningKeyOptions) => {
  const { key, keyring } = await importSigningKey(options, process.env, silentLogger);
  await keyring.close();
  return key;
};

test('finds the ids of the keys that can sign', () => {
  const primary = 'sec:u:3072:1:1234567890ABCDEF:1700000000:::u:::scESC:::+:::23::0:\n';
  const certOnly = 'sec:u:3072:1:1111222233334444:1700000000:::u:::cSC:::+:::23::0:\n';
  const encrypt = 'ssb:u:3072:1:FEDCBA0987654321:1700000000::::::e:::+:::23:\n';
  const sign = 'ssb:u:3072:1:5555666677778888:1700000000::::::s:::+:::23:\n';
  const fingerprint = 'fpr:::::::::AAAA1111BBBB2222CCCC33331234567890ABCDEF:\n';
  assert.deepEqual(parseSigningIds(primary + fingerprint + encrypt), ['1234567890ABCDEF']);
  assert.deepEqual(parseSigningIds(certOnly + fingerprint + sign), ['5555666677778888']);
  assert.deepEqual(parseSigningIds(certOnly + encrypt), []);
  assert.equal(
    parseSigningIds('pub:u:3072:1:9999000011112222:1700000000:::u:::scESC::::::23::0:\n'),
    undefined,
  );

  const [grip1, grip2] = ['1'.repeat(40), '2'.repeat(40)];
  const grips = (first: string, second: string): string =>
    `${first}${fingerprint}grp:::::::::${grip1}:\n${second}grp:::::::::${grip2}:\n`;
  assert.deepEqual(parseSigningKeygrips(grips(primary, encrypt)), [grip1]);
  assert.deepEqual(parseSigningKeygrips(grips(certOnly, sign)), [grip2]);
  assert.deepEqual(parseSigningKeygrips(grips(primary, sign)), [grip1, grip2]);
  assert.deepEqual(
    parseSigningKeygrips('pub:u:3072:1:9999000011112222:1700000000:::u:::scESC::::::23::0:\n'),
    [],
  );
});

test('finds the fingerprint of an imported key', () => {
  const fingerprint = 'DDDD4444EEEE5555FFFF66661111222233334444';
  const others = `[GNUPG:] KEY_CONSIDERED ${fingerprint} 0\n[GNUPG:] IMPORTED 33334444 Argo CD <test@example.com>\n`;
  const imported = `[GNUPG:] IMPORT_OK 1 ${fingerprint}\n`;
  for (const output of [imported, `${others}${imported}[GNUPG:] IMPORT_RES 1 0 0 0 0 0 0 0 0 1 0 0 0 0\n`]) {
    assert.equal(importedFingerprint(output), fingerprint);
  }
  for (const output of ['', others, '[GNUPG:] NODATA 1\n', '[GNUPG:] IMPORT_OK 1 1111222233334444\n']) {
    assert.throws(
      () => importedFingerprint(output),
      /could not determine fingerprint from gpg import output/,
    );
  }
});

test('compares the key of a signature', () => {
  const key = { id: '', fingerprint: '', signingIds: ['55556666AABBCCDD'] };
  for (const id of ['55556666AABBCCDD', 'DDDD4444EEEE5555FFFF666655556666AABBCCDD', '55556666aabbccdd\n']) {
    assert.ok(isSignedWith(key, id), id);
  }
  for (const id of ['DEADBEEFDEADBEEF', 'AABBCCDD', '', ' ']) assert.ok(!isSignedWith(key, id), id);
});

test('imports keys', async () => {
  const simple = newKey({ key: 'sign' });
  const key = await importKey(simple);
  assert.equal(key.id, key.fingerprint.slice(-16));
  assert.deepEqual(key.signingIds, [key.id]);
  const config = join(simple.gpgHome, 'gpg-agent.conf');
  assert.match(readFileSync(config, 'utf8'), /^allow-preset-passphrase$/m);
  assert.equal(statSync(config).mode & 0o777, 0o600);
  assert.deepEqual(await importKey(simple), key, 'again after a restart');

  const withSubkey = await importKey(newKey({ key: 'cert', subkey: 'sign' }));
  assert.equal(withSubkey.signingIds.length, 1);
  assert.notEqual(withSubkey.signingIds[0], withSubkey.id, 'the subkey signs');

  await assert.rejects(importKey(newKey({ key: 'cert', subkey: 'encrypt' })), {
    message: /^failed to import signing key: imported key [0-9A-F]{40} has no signing-capable \(sub\)key$/,
  });
});

test('rejects files without a usable key', async () => {
  const key = newKey({ key: 'sign', passphrase: PASSPHRASE });
  const file = (name: string, content: string): string => {
    writeFileSync(join(key.home, name), content);
    return join(key.home, name);
  };
  const missing = join(key.home, 'missing');
  await assert.rejects(CommitServer.start({ signingKey: { keyFile: missing, gpgHome: gnupgHome() } }), {
    code: 'CONFIG_INVALID',
  });
  const cases: [Partial<SigningKeyOptions>, RegExp][] = [
    [{ keyFile: missing }, /^failed to read signing key from .*missing: .*no such file or directory$/],
    [{ keyFile: file('empty', '  \n') }, /^signing key file .*empty is empty$/],
    [
      { passphraseFile: missing },
      /^failed to read signing key passphrase from .*missing: .*no such file or dir/,
    ],
    [
      { keyFile: file('invalid', 'not-a-key') },
      /^failed to import signing key: failed to import signing key: /,
    ],
    [
      { keyFile: join(key.home, 'publicKey') },
      /^failed to import signing key: imported key [0-9A-F]{40} .*secret/,
    ],
  ];
  for (const [changes, message] of cases) {
    const { home: _, ...options } = { ...key, gpgHome: gnupgHome(), ...changes };
    await assert.rejects(importKey(options), (error: Error) => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /s3cret/);
      return true;
    });
  }
});

test('reads the settings from the environment', () => {
  const keyFile = '/app/config/gpg/signing/signingKey';
  const passphraseFile = '/app/config/gpg/signing/passphrase';
  const optionsFor = (key: string, passphrase: string) =>
    commitServerOptionsFromEnv({
      ARGOCD_GNUPGHOME: '/gpg',
      ARGOCD_COMMIT_SERVER_SIGNING_KEY_PATH: key,
      ARGOCD_COMMIT_SERVER_SIGNING_KEY_PASSPHRASE_FILE: passphrase,
    }).signingKey;
  assert.equal(optionsFor('', ''), undefined);
  assert.deepEqual(optionsFor(keyFile, ''), { keyFile, gpgHome: '/gpg' });
  assert.deepEqual(optionsFor(keyFile, passphraseFile), { keyFile, passphraseFile, gpgHome: '/gpg' });
  assert.throws(() => optionsFor('', passphraseFile), {
    message:
      'signing-key-passphrase-file is set but signing-key-path is empty; set signing-key-path to enable signing',
  });
});

test('a server signs commits with a protected key', async () => {
  const { home, ...signingKey } = newKey({ key: 'cert', subkey: 'sign', passphrase: PASSPHRASE });
  const remote = new Remote(importStream([{ branch: 'main', files: { a: '' } }]));
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', write: (line) => lines.push(line) });
  const server = await CommitServer.start({ signingKey, env: remote.env, logger });
  try {
    const { hydratedSha = '' } = await server.commitHydratedManifests(requestFor());
    const env = { GNUPGHOME: home };
    const status = command(remote.directory, 'git', ['log', '-1', '--format=%G? %GS', hydratedSha], { env });
    assert.equal(status, 'G Argo CD Test <test@example.com>');
    assert.equal(remote.git(['rev-parse', 'env/dev-next']), hydratedSha);
    // Without changes there is no commit, and so nothing to sign.
    const again = await server.commitHydratedManifests(requestFor({ drySha: 'dry-2' }));
    assert.equal(again.hydratedSha, hydratedSha);
  } finally {
    await server.close();
  }
  assert.ok(lines.some((line) => line.includes('Hydrated commit signing enabled')));
  for (const line of lines) assert.doesNotMatch(line, /s3cret/);
});

test('does not push a commit whose signature is wrong', async () => {
  const options = newKey({ key: 'sign' });
  const { key, keyring } = await importSigningKey(options, process.env, silentLogger);
  const stranger = { ...key, signingIds: ['DEADBEEFDEADBEEF'] };
  // `git log` tells the state of the signature; here it lies.
  const lying = (answer: string) => {
    const directory = temporaryDirectory();
    const git = command('/', 'sh', ['-c', 'command -v git']);
    const script = `#!/bin/sh\ncase "$*" in *%G*) ${answer};; esac\nexec ${git} "$@"\n`;
    writeFileSync(join(directory, 'git'), script, { mode: 0o755 });
    return { PATH: `${directory}:${process.env.PATH}` };
  };
  const cases = [
    { env: {}, reason: 'wrong_key', message: /signed by key/, signer: stranger },
    { env: lying(`printf B:${key.id}; exit 0`), reason: 'bad_status', message: /signature status/ },
    { env: lying('printf N:; exit 0'), reason: 'bad_status', message: /signature status/ },
    { env: lying('echo boom >&2; exit 1'), reason: 'verify', message: /verify signature.*boom/ },
    {
      env: {},
      reason: 'commit',
      message: /failed to create signed commit/,
      signer: { ...key, id: 'DEADBEEFDEADBEEF' },
    },
  ];
  try {
    for (const { env, reason, message, signer = key } of cases) {
      const remote = new Remote(importStream([{ branch: 'env/dev', files: { a: '' } }]), env);
      const refs = remote.refs();
      const registry = new MetricsRegistry();
      const service = remote.service({
        signing: { key: signer, gpgHome: options.gpgHome },
        metrics: commitMetrics(registry),
      });
      await assert.rejects(service.commitHydratedManifests(requestFor()), message);
      assert.deepEqual(remote.refs(), refs);
      assert.match(
        registry.render(),
        new RegExp(`argocd_commitserver_signing_failure_total\\{.*reason="${reason}".*\\} 1`),
      );
    }
  } finally {
    await keyring.close();
  }
});

test('does not push anything when the passphrase is wrong', async () => {
  // As with the original, GnuPG notices this only when it uses the key.
  const { home, ...signingKey } = newKey({ key: 'sign', passphrase: PASSPHRASE });
  writeFileSync(join(home, 'passphrase'), 'wrong');
  const remote = new Remote(importStream([{ branch: 'env/dev', files: { a: '' } }]));
  const refs = remote.refs();
  const server = await CommitServer.start({ signingKey, env: remote.env });
  try {
    await assert.rejects(server.commitHydratedManifests(requestFor()), /failed to create signed commit/);
  } finally {
    await server.close();
  }
  assert.deepEqual(remote.refs(), refs);
});
