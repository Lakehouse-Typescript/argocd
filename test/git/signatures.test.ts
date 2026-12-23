/** Ported from `util/git/gpg_verification_test.go` and `util/sourceintegrity`. */
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { SourceIntegrity, SourceIntegrityGitPolicy } from '../../src/api/types.ts';
import { GitClient } from '../../src/git/client.ts';
import { GpgKeyring, isFingerprint, isKeyId, readPublicKeys, toKeyId } from '../../src/git/gpg.ts';
import { GitPublisher } from '../../src/git/publisher.ts';
import { parseTagStatus, type SignatureStatus, type SignedRevision } from '../../src/git/signatures.ts';
import {
  assertIntegrity,
  hasIntegrityCriteria,
  parseGitVerification,
  verifyGitSource,
} from '../../src/git/source-integrity.ts';
import { command, TestRepository, temporaryDirectory } from './support.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'git');
const keyData = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

/** A keyring in a directory with a short name: the path of the agent's socket has a small length limit. */
function temporaryKeyring(): GpgKeyring {
  const keyring = new GpgKeyring(mkdtempSync(join(tmpdir(), 'gpg-')));
  after(async () => {
    await keyring.close();
    rmSync(keyring.home, { recursive: true, force: true });
  });
  return keyring;
}

function generateKey(home: string, name: string, extra = ''): string {
  const recipe = `Key-Type: RSA\nKey-Length: 2048\n${extra}Name-Real: ${name} User\nName-Email: ${name}@example.com\nExpire-Date: 0\n%no-protection\n%commit\n`;
  command('/', 'gpg', ['--homedir', home, '--batch', '--generate-key'], { input: recipe });
  const keys = command('/', 'gpg', ['--homedir', home, '--list-keys', '--with-colons']).split('\n');
  return keys.findLast((line) => line.startsWith('pub:'))?.split(':')[4] ?? '';
}

describe('keyring', () => {
  const keyring = temporaryKeyring();
  before(() => keyring.initialize());

  test('is created again after a restart', async () => {
    const [key] = await keyring.list();
    assert.equal(key?.trust, 'ultimate');
    await keyring.close();
    await keyring.initialize();
    const keys = await keyring.list();
    assert.equal(keys.length, 1);
    assert.notEqual(keys[0]?.keyID, key.keyID);
    assert.equal(await keyring.hasSecretKey(keys[0]?.keyID ?? ''), true);
  });

  test('refuses files and directories of others', async () => {
    const file = join(temporaryDirectory(), 'file');
    writeFileSync(file, '');
    await assert.rejects(new GpgKeyring(file).initialize(), /does not point to a directory/);
    const foreign = temporaryDirectory();
    writeFileSync(join(foreign, 'trustdb.gpg'), '');
    await assert.rejects(new GpgKeyring(foreign).initialize(), /refusing to remove directory/);
  });

  test('imports, trusts and deletes keys', async () => {
    const id = '4AEE18F83AFDEB23';
    const [imported, ...others] = await keyring.import(keyData('github.asc'));
    assert.equal(others.length, 0);
    assert.equal(imported?.keyID, id);
    assert.match(imported.owner ?? '', /noreply@github.com/);
    const [key] = await keyring.list([id]);
    assert.equal(key?.trust, 'unknown');
    assert.equal(key.subType, 'rsa2048');
    assert.match(key.keyData ?? '', /^-----BEGIN PGP PUBLIC KEY BLOCK-----/);
    await keyring.setTrust([key.fingerprint ?? ''], 'ultimate');
    assert.equal((await keyring.list([key.fingerprint ?? '']))[0]?.trust, 'ultimate');
    assert.equal(await keyring.primaryKeyId(id), id);
    assert.equal(await keyring.hasSecretKey(id), false);
    await assert.rejects(keyring.primaryKeyId('DEADBEEFDEADBEEF'));
    await assert.rejects(keyring.importFile(join(FIXTURES, 'garbage.asc')));
    await keyring.delete(id);
    await assert.rejects(keyring.delete(id));
    assert.equal((await keyring.importFile(join(FIXTURES, 'multi.asc'))).length, 2);
    assert.equal((await keyring.list()).length, 3);
  });

  test('follows a directory with keys', async () => {
    const directory = temporaryDirectory();
    const files = {
      F7842A5CEAA9C0B1: 'janedoe.asc',
      FDC79815400D88A9: 'johndoe.asc',
      B6CB0E2A5167FEF3: 'johndoe-ecc.asc',
      '4AEE18F83AFDEB23': 'github.asc',
    };
    await keyring.syncFrom(directory);
    for (const [id, name] of Object.entries(files)) copyFileSync(join(FIXTURES, name), join(directory, id));
    const { added, removed } = await keyring.syncFrom(directory);
    assert.deepEqual(added.sort(), Object.keys(files).sort());
    assert.deepEqual(removed, []);
    assert.equal((await keyring.list(['4AEE18F83AFDEB23']))[0]?.trust, 'ultimate');
    rmSync(join(directory, '4AEE18F83AFDEB23'));
    assert.deepEqual(await keyring.syncFrom(directory), { added: [], removed: ['4AEE18F83AFDEB23'] });
  });

  test('reads keys without a keyring', async () => {
    assert.equal((await readPublicKeys(keyData('multi.asc'))).length, 2);
    const [key] = await readPublicKeys(keyData('unicode.asc'));
    assert.equal(key?.owner, 'Zoë Müller-Назаров 测试 🔑 (UTF-8 charset demo) <utf8-demo@example.invalid>');
    await assert.rejects(readPublicKeys(keyData('garbage.asc')));
  });

  test('key ids', () => {
    const fingerprint = '5DE3E0509C47EA3CF04A42D34AEE18F83AFDEB23';
    assert.equal(toKeyId(fingerprint), '4AEE18F83AFDEB23');
    assert.equal(toKeyId('4AEE18F83AFDEB23'), '4AEE18F83AFDEB23');
    for (const text of ['AEE18F83AFDEB23', `${fingerprint}23`, 'abcdefghijklmn', '-4AEE18F83AFDEB2']) {
      assert.throws(() => toKeyId(text), { message: `'${text}' is not a valid GnuPG key ID` });
    }
    assert.equal(isKeyId(fingerprint), false);
    assert.equal(isFingerprint(fingerprint), true);
  });
});

/** A clone in which the tests commit directly. */
class SignedRepository {
  readonly keyring = temporaryKeyring();
  readonly client: GitClient;
  readonly repo: TestRepository;

  constructor() {
    this.repo = new TestRepository();
    this.client = new GitClient({
      repoUrl: this.repo.url,
      root: this.repo.directory,
      gpgHome: this.keyring.home,
    });
  }

  git(...args: string[]): void {
    command(this.repo.directory, 'git', args, {
      env: {
        GNUPGHOME: this.keyring.home,
        GIT_AUTHOR_NAME: 'Test "a,b" User',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Tagging user',
        GIT_COMMITTER_EMAIL: 'tagger@example.com',
      },
    });
  }

  commit(message: string, key = '', ...args: string[]): string {
    const signature = key === '' ? '--no-gpg-sign' : `--gpg-sign=${key}`;
    this.git('commit', '--quiet', '--allow-empty', '--no-edit', `--message=${message}`, signature, ...args);
    return this.repo.git('rev-parse', 'HEAD');
  }

  /** The signatures of the history as `status=key`. */
  async history(revision: string): Promise<string[]> {
    const { signatures } = await this.client.listSignatures(revision, true);
    return signatures.map(({ status, keyId }) => `${status}=${keyId}`);
  }
}

const SEAL = '--trailer=ArgoCD-gpg-seal: XXX';

describe('listSignatures', () => {
  test('reads merged histories and revoked keys', async () => {
    const repo = new SignedRepository();
    const main = generateKey(repo.keyring.home, 'main');
    const other = generateKey(repo.keyring.home, 'other');
    repo.commit('root', main);
    repo.git('checkout', '--quiet', '-b', 'left');
    repo.commit('right', other);
    repo.git('checkout', '--quiet', 'master');
    repo.commit('left', main);
    repo.git('merge', '--quiet', 'left', '--no-edit', '--message=merge', `--gpg-sign=${main}`);
    const tip = repo.commit('main', main);
    const sorted = async (): Promise<string[]> => (await repo.history(tip)).sort();
    assert.deepEqual(await sorted(), [...Array(4).fill(`signed=${main}`), `signed=${other}`].sort());
    command('/', 'gpg', ['--homedir', repo.keyring.home, '--batch', '--command-fd=0', '--edit-key', main], {
      input: 'revkey\ny\n2\nAutomated revocation\n\ny\nsave\n',
    });
    assert.deepEqual(
      await sorted(),
      [`signed=${other}`, ...Array(4).fill(`signed with revoked key=${main}`)].sort(),
    );
  });

  test('stops at signed seals only', async () => {
    const repo = new SignedRepository();
    const key = generateKey(repo.keyring.home, 'trusted');
    const signed = `signed=${key}`;
    assert.deepEqual(await repo.history(repo.commit('signed', key)), [signed]);
    assert.deepEqual(await repo.history(repo.commit('unsigned')), ['unsigned=', signed]);
    assert.deepEqual(await repo.history(repo.commit('signed', key)), [signed, 'unsigned=', signed]);
    const seal = repo.commit('seal', key, SEAL);
    assert.deepEqual(await repo.history(seal), [signed]);
    assert.deepEqual(await repo.history(repo.commit('signed', key)), [signed, signed]);
    const past = repo.commit('unsigned past');
    const falseSeal = repo.commit('unsigned seal', '', SEAL);
    const tip = repo.commit('signed', key);
    const { signatures } = await repo.client.listSignatures(tip, true);
    assert.deepEqual(
      signatures
        .map(({ revision }) => revision)
        .filter((revision) => [tip, falseSeal, past, seal].includes(revision)),
      [tip, falseSeal, past, seal],
    );
    assert.equal(signatures.at(-1)?.revision, seal);
  });

  test('reads tags', async () => {
    const repo = new SignedRepository();
    const commitKey = generateKey(repo.keyring.home, 'commit');
    const tagKey = generateKey(repo.keyring.home, 'tag');
    repo.commit('unsigned');
    const commit = repo.commit('signed', commitKey);
    repo.git('tag', '--message=signed tag', `--local-user=${tagKey}`, '1.0.0', 'HEAD~1');
    repo.git('tag', '--message=unsigned tag', 'dev', 'HEAD');
    repo.git('tag', 'light', 'HEAD');
    for (const revision of ['1.0.0', '1.*']) {
      const { signatures, legacyOutput } = await repo.client.listSignatures(revision, false);
      assert.equal(signatures.length, 1);
      const [signature] = signatures;
      assert.equal(signature?.revision, '1.0.0');
      assert.equal(signature.status, 'signed');
      assert.equal(signature.keyId, tagKey);
      assert.equal(signature.author, 'Tagging user "<tagger@example.com>"');
      const verification = parseGitVerification(legacyOutput);
      assert.equal(verification.result, 'Good');
      assert.equal(verification.keyId, tagKey);
      assert.equal(verification.trust, 'ultimate');
      assert.equal(verification.identity, 'tag User <tag@example.com>');
    }
    const unsigned = await repo.client.listSignatures('dev', false);
    assert.deepEqual([unsigned.signatures[0]?.status, unsigned.signatures[0]?.keyId], ['unsigned', '']);
    assert.equal(unsigned.legacyOutput, '');
    const deep = await repo.client.listSignatures('dev', true);
    assert.deepEqual(
      deep.signatures.map(({ status }) => status),
      ['unsigned', 'signed', 'unsigned'],
    );
    const light = await repo.client.listSignatures('light', false);
    assert.equal(light.signatures[0]?.revision, commit);
    assert.equal(light.signatures[0]?.author, 'Test "a,b" User <test@example.com>');
    await assert.rejects(
      repo.client.listSignatures('5555.*', false),
      /version matching constraint not found/,
    );
  });

  test('accepts subkeys of an allowed key', async () => {
    const repo = new SignedRepository();
    const subkey = 'Subkey-Type: RSA\nSubkey-Length: 2048\nSubkey-Usage: sign\nKey-Usage: cert\n';
    const primary = generateKey(repo.keyring.home, 'primary', subkey);
    const commit = repo.commit('signed', primary);
    const check = (keys: string[]) =>
      verifyGitSource(policyFor({ mode: 'head', keys }), repo.client, commit, { keyring: repo.keyring });
    const accepted = await check([primary]);
    assert.deepEqual(accepted?.result, { Checks: [{ Name: 'GIT/GPG', Problems: null }] });
    assert.match(accepted.description, /^Good signature from Test "a,b" User <test@example.com> key /);
    const rejected = await check(['0000000000000000']);
    assert.match(rejected?.description ?? '', /this key is not allowed in AppProject$/);
    assert.throws(
      () => assertIntegrity(rejected?.result),
      /^ArgoError: GIT\/GPG: .*signed with unallowed key/,
    );
  });

  test('signs commits', async () => {
    const repo = new SignedRepository();
    const key = generateKey(repo.keyring.home, 'signing');
    const publisher = new GitPublisher(repo.client);
    await publisher.setAuthor('test', 'test@example.com');
    repo.repo.write({ a: '1' });
    await publisher.commit('signed', key);
    const signed = await repo.client.currentCommit();
    await assert.rejects(publisher.commit('nothing', key), /failed to create signed commit/);
    repo.commit('unsigned');
    assert.deepEqual(await publisher.signatureStatus(signed), { status: 'G', keyId: key });
    assert.deepEqual(await publisher.signatureStatus('HEAD'), { status: 'N', keyId: '' });
    await assert.rejects(publisher.signatureStatus('0'.repeat(40)), /failed to read signature status/);
  });
});

test('parseTagStatus', () => {
  const failure = new Error('fake');
  assert.deepEqual(parseTagStatus('error: no signature found', failure), { status: 'unsigned', keyId: '' });
  assert.throws(() => parseTagStatus('the unexpected have happened', failure), { message: 'fake' });
  assert.throws(() => parseTagStatus('Buahahaha!', undefined), {
    message: 'unexpected `git verify-tag --raw` output: "Buahahaha!"',
  });
  const missing = `[GNUPG:] NEWSIG
[GNUPG:] ERRSIG D56C4FCA57A46444 1 10 00 1763632400 9 EA459B49595CBE3FD1FBA303D56C4FCA57A46444
[GNUPG:] NO_PUBKEY D56C4FCA57A46444
[GNUPG:] FAILURE gpg-exit 33554433`;
  assert.deepEqual(parseTagStatus(missing, undefined), {
    status: 'signed with key not in keyring',
    keyId: 'D56C4FCA57A46444',
  });
  const good = `[GNUPG:] NEWSIG user17@example.com
[GNUPG:] KEY_CONSIDERED D7E87AF6B99E64079FFECC029515ACB41E14E7F9 0
[GNUPG:] GOODSIG 9515ACB41E14E7F9 User N17 <user17@example.com>
[GNUPG:] TRUST_ULTIMATE 0 pgp user17@example.com`;
  assert.deepEqual(parseTagStatus(good, undefined), { status: 'signed', keyId: '9515ACB41E14E7F9' });
});

const policyFor = (gpg: SourceIntegrityGitPolicy['gpg']): SourceIntegrity => ({
  git: { policies: [{ repos: [{ url: '*' }], gpg }] },
});

describe('policies', () => {
  const policy = (mode: string, ...urls: string[]): SourceIntegrityGitPolicy => ({
    repos: urls.map((url) => ({ url })),
    gpg: { mode, keys: null },
  });
  const prefix = 'https://example.com/group/';
  const integrity: SourceIntegrity = {
    git: {
      policies: [
        policy('head', `${prefix}*`, `!${prefix}*-legacy.git`, `!${prefix}*-critical.git`),
        policy('none', `${prefix}*-legacy.git`),
        policy('strict', `${prefix}*-critical.git`),
        policy('head', `${prefix}duplicated.git`),
      ],
    },
  };
  const keyring = new GpgKeyring('/nonexistent');
  const asked: [string, boolean][] = [];
  const verify = (repoUrl: string) =>
    verifyGitSource(
      integrity,
      {
        repoUrl,
        listSignatures: async (revision, deep) => {
          asked.push([revision, deep]);
          return { signatures: [signature('', 'unsigned')], legacyOutput: '' };
        },
      },
      'main',
      { keyring },
    );

  test('are selected by the URL', async () => {
    assert.ok(await verify(`${prefix}head.git`));
    assert.equal(await verify(`${prefix}foo-legacy.git`), undefined);
    assert.ok(await verify(`${prefix}bar-critical.git`));
    assert.equal(await verify('https://example.org/foo/bar.git'), undefined);
    assert.deepEqual(asked, [
      ['main', false],
      ['main', true],
    ]);
    await assert.rejects(verify(`${prefix}duplicated.git`), {
      message: `multiple (2) git source integrity policies found for repo URL: ${prefix}duplicated.git`,
    });
  });

  test('hasIntegrityCriteria', () => {
    const has = (repoURL: string, more = {}): boolean =>
      hasIntegrityCriteria(integrity, [{ repoURL, ...more }]);
    assert.equal(has(`${prefix}head.git`), true);
    assert.equal(has(`${prefix}head.git`, { chart: 'chart' }), false);
    assert.equal(has(`${prefix}foo-legacy.git`), false);
    assert.equal(has(`${prefix}duplicated.git`), true);
    assert.equal(has('oci://example.com/group/a'), false);
    assert.equal(hasIntegrityCriteria(undefined, [{ repoURL: `${prefix}head.git` }]), false);
    assert.equal(hasIntegrityCriteria({ git: { policies: null } }, [{ repoURL: 'a' }]), false);
    process.env['ARGOCD_GPG_ENABLED'] = 'false';
    assert.equal(has(`${prefix}head.git`), false);
    delete process.env['ARGOCD_GPG_ENABLED'];
  });

  test('need a known mode', async () => {
    const client = { repoUrl: 'a', listSignatures: () => Promise.reject(new Error('unexpected')) };
    await assert.rejects(verifyGitSource(policyFor({ mode: 'foobar', keys: [] }), client, 'x', { keyring }), {
      message: 'unknown GPG mode "foobar" configured for GIT source integrity',
    });
  });
});

const REVISION = 'aafc9e88599f24802b113b6278e42eaadda32cd6';
const AUTHOR = 'Commit Author <nereply@acme.com>';
const GOOD = 'AAAAAAAAAAAAAAAA';

const signature = (keyId: string, status: SignatureStatus, revision = REVISION): SignedRevision => ({
  revision,
  status,
  keyId,
  date: 'ignored',
  author: AUTHOR,
});

/** What `git verify-commit` prints for a good signature. */
const verified = (key: string): string => `gpg: Signature made Wed Feb 26 23:22:34 2020 CET
gpg:                using RSA key ${key}
gpg: Good signature from "test user <testuser@example.com>" [ultimate]`;

describe('problems', () => {
  const problemsOf = async (signatures: SignedRevision[], keys = [GOOD, 'BBBBBBBBBBBBBBB']) => {
    const client = {
      repoUrl: 'https://example.com/a.git',
      listSignatures: async () => ({ signatures, legacyOutput: verified(GOOD) }),
    };
    const context = { keyring: new GpgKeyring('/nonexistent') };
    const report = await verifyGitSource(policyFor({ mode: 'strict', keys }), client, REVISION, context);
    return { problems: report?.result.Checks?.[0]?.Problems ?? [], description: report?.description };
  };
  const line = (text: string, keyId: string): string =>
    `Failed verifying revision ${REVISION} by '${AUTHOR}': ${text} (key_id=${keyId})`;

  test('are reported once for each key', async () => {
    const found = await problemsOf([
      signature('bad', 'signed with revoked key'),
      signature(GOOD, 'signed'),
      signature('also_bad', 'signed with untrusted key'),
      signature('bad', 'signed with revoked key'),
    ]);
    assert.deepEqual(found, {
      problems: [line('signed with revoked key', 'bad'), line('signed with untrusted key', 'also_bad')],
      description: `Invalid signature from ${AUTHOR} key bad`,
    });
  });

  test('are all reported for unsigned commits', async () => {
    const unsigned = signature('', 'unsigned');
    assert.deepEqual(await problemsOf([unsigned, unsigned, unsigned]), {
      problems: Array(3).fill(line('unsigned', '')),
      description: 'Revision is not signed.',
    });
  });

  test('are limited to ten', async () => {
    const { problems } = await problemsOf(
      Array.from({ length: 14 }, (_, index) => signature(`key${index}`, 'bad signature')),
    );
    assert.deepEqual(
      problems,
      Array.from({ length: 10 }, (_, index) => line('bad signature', `key${index}`)),
    );
  });

  test('of older commits do not change the description', async () => {
    const found = await problemsOf([signature(GOOD, 'signed'), signature(GOOD, 'bad signature')]);
    assert.deepEqual(found, {
      problems: [line('bad signature', GOOD)],
      description: `Good signature from ${AUTHOR} key ${GOOD}`,
    });
  });

  test('are reported for tags and commits with the same key', async () => {
    const key = '9c698b961c1088db';
    const { problems } = await problemsOf([
      signature(key, 'signed', 'tag'),
      signature(key, 'signed'),
      signature(key, 'signed'),
    ]);
    assert.deepEqual(problems, [
      `Failed verifying revision tag by '${AUTHOR}': signed with unallowed key (key_id=${key})`,
      line('signed with unallowed key', key),
    ]);
  });

  test('accepts fingerprints as keys', async () => {
    const { problems } = await problemsOf([signature(GOOD, 'signed')], [`01234567890123456789abcd${GOOD}`]);
    assert.deepEqual(problems, []);
  });
});

test('parseGitVerification', () => {
  assert.deepEqual(parseGitVerification(verified(`D6E87BF6B9AE64079FFEDC02${GOOD}`)), {
    result: 'Good',
    message: 'Success verifying the commit signature.',
    date: 'Wed Feb 26 23:22:34 2020 CET',
    cipher: 'RSA',
    keyId: GOOD,
    identity: 'test user <testuser@example.com>',
    trust: 'ultimate',
  });
  const lines = verified(GOOD).split('\n');
  const results: [text: string, result: string, message?: RegExp][] = [
    [verified(GOOD).replace('Good', 'BAD'), 'Bad'],
    [verified(GOOD).replace('Good', 'Expired'), 'Invalid'],
    [`${lines[0]}\n${lines[1]}\ngpg:                issuer "a@example.com"\n${lines[2]}`, 'Good'],
    [`${lines[0]}\n${lines[1]}\ngpg: Can't check signature: No public key`, 'Invalid', /No public key/],
    [verified('123'), 'Unknown', /Invalid PGP key ID/],
    [lines.slice(0, 2).join('\n'), 'Unknown', /end-of-file/],
    ['something', 'Unknown', /no verification data found, lines parsed 1/],
    ['line\n'.repeat(41), 'Unknown', /Too many lines/],
  ];
  for (const [text, result, message = /./] of results) {
    const verification = parseGitVerification(text);
    assert.equal(verification.result, result, text);
    assert.match(verification.message, message);
  }
});
