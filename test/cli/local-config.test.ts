/** Ports of the tests in util/localconfig and util/config of the original, and what we add to them. */
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Defaults } from '../../src/cli/defaults.ts';
import {
  configDirectory,
  LocalConfig,
  promptsEnabled,
  readLocalConfig,
  writeLocalConfig,
} from '../../src/cli/local-config.ts';
import { usernameOf } from '../../src/cli/session.ts';

const CONFIG = `contexts:
- name: argocd1.example.com:443
  server: argocd1.example.com:443
  user: argocd1.example.com:443
- name: argocd2.example.com:443
  server: argocd2.example.com:443
  user: argocd2.example.com:443
- name: localhost:8080
  server: localhost:8080
  user: localhost:8080
current-context: localhost:8080
servers:
- server: argocd1.example.com:443
- server: argocd2.example.com:443
- plain-text: true
  server: localhost:8080
users:
- auth-token: vErrYS3c3tReFRe$hToken
  name: argocd1.example.com:443
  refresh-token: vErrYS3c3tReFRe$hToken
- auth-token: vErrYS3c3tReFRe$hToken
  name: argocd2.example.com:443
  refresh-token: vErrYS3c3tReFRe$hToken
- auth-token: vErrYS3c3tReFRe$hToken
  name: localhost:8080`;

const home = mkdtempSync(join(tmpdir(), 'argocd-config-'));
after(() => rmSync(home, { recursive: true, force: true }));
let count = 0;
function configFile(text: string, mode = 0o600): string {
  const path = join(home, `config-${count++}`);
  writeFileSync(path, text);
  chmodSync(path, mode);
  return path;
}

describe('local configuration', () => {
  it('names users like GetUsername', () => {
    assert.equal(usernameOf('admin:login'), 'admin');
    assert.equal(usernameOf('admin'), 'admin');
    assert.equal(usernameOf(''), '');
  });

  const refused = (mode: string): RegExp =>
    new RegExp(
      `^ArgoError: config file has incorrect permission flags ${mode}, change the file permission either`,
    );
  for (const [mode, problem] of [
    [0o700, refused('-rwx------')],
    [0o777, refused('-rwxrwxrwx')],
    [0o600, undefined],
    [0o400, undefined],
    [0o300, refused('--wx------')],
  ] as const)
    it(`checks the mode ${mode.toString(8)}`, () => {
      const path = configFile(CONFIG, mode);
      if (problem === undefined) assert.equal(readLocalConfig(path)?.contexts.length, 3);
      else assert.throws(() => readLocalConfig(path), problem);
    });

  it('knows whether to ask', () => {
    assert.equal(promptsEnabled(configFile(`${CONFIG}\nprompts-enabled: true`)), true);
    assert.equal(promptsEnabled(configFile(`${CONFIG}\nprompts-enabled: false`)), false);
    assert.equal(promptsEnabled(configFile('broken: [')), false);
    assert.equal(promptsEnabled(join(home, 'none')), false);
  });

  it('forgets both tokens of a user', () => {
    const config = LocalConfig.parse(CONFIG);
    const name = 'argocd1.example.com:443';
    assert.equal(config.resolve(name).user['auth-token'], 'vErrYS3c3tReFRe$hToken');
    assert.equal(config.removeToken(name), true);
    assert.equal(config.removeToken('localhost'), false);
    assert.deepEqual(config.resolve(name).user, { name, 'auth-token': '', 'refresh-token': '' });
  });

  it('reads files like the original', () => {
    assert.equal(readLocalConfig('/nonexistent/path/config'), undefined);
    assert.throws(
      () => readLocalConfig(configFile('invalid: yaml: content: [')),
      /failed to parse config file/,
    );
    assert.deepEqual(readLocalConfig(configFile('')), new LocalConfig());
    const config = readLocalConfig(configFile(CONFIG));
    assert.equal(config?.currentContext, 'localhost:8080');
    assert.equal(config?.contexts.length, 3);
  });

  it('writes a file that only the owner can read, and nothing else', async () => {
    const directory = join(home, 'new', 'argocd');
    const path = join(directory, 'config');
    await writeLocalConfig(LocalConfig.parse(CONFIG), path);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(directory), ['config']);
    assert.deepEqual(readLocalConfig(path), LocalConfig.parse(CONFIG));
    await writeLocalConfig(new LocalConfig(), path);
    assert.deepEqual(readdirSync(directory), ['config']);
    assert.deepEqual(readLocalConfig(path), new LocalConfig());
  });

  it('keeps a link to the file', async () => {
    const target = configFile(CONFIG);
    const link = join(home, 'link');
    symlinkSync(target, link);
    await writeLocalConfig(new LocalConfig(), link);
    assert.equal(readFileSync(target, 'utf8'), String(new LocalConfig()));
  });

  it('finds its directory', () => {
    assert.equal(configDirectory({ HOME: home }), join(home, '.config', 'argocd'));
    assert.equal(configDirectory({ HOME: home, XDG_CONFIG_HOME: '/xdg' }), '/xdg/argocd');
    assert.equal(configDirectory({ HOME: home, ARGOCD_CONFIG_DIR: '/other' }), '/other');
    assert.throws(() => configDirectory({}), /\$HOME is not defined/);
  });
});

describe('ARGOCD_OPTS', () => {
  const options = (text?: string): Defaults => new Defaults(text === undefined ? {} : { ARGOCD_OPTS: text });

  it('has the fallback without a flag', () => {
    assert.equal(options().text('foo', 'foo'), 'foo');
    assert.equal(options('').text('foo', 'foo'), 'foo');
  });
  it('refuses other words', () => {
    assert.throws(() => options('rubbish'), /ARGOCD_OPTS invalid at 'rubbish'/);
  });
  for (const text of ['--foo', '--foo --bar baz', '--bar baz --foo --qux', '--bar baz --foo'])
    it(`reads the switch in ${text}`, () => assert.equal(options(text).bool('foo'), true));
  for (const text of ['--foo 2', '--foo 2 --bar baz', '--bar baz --foo 2 --qux', '--bar baz --foo 2'])
    it(`reads the number in ${text}`, () => assert.equal(options(text).int('foo'), 2));
  for (const text of ['--foo bar', '--baz --foo bar --qux', '--baz --foo bar', '--foo=bar'])
    it(`reads the text in ${text}`, () => assert.equal(options(text).text('foo'), 'bar'));
  for (const text of ["--foo 'bar baz'", '--foo "bar baz"'])
    it(`reads the quoted text in ${text}`, () => assert.equal(options(text).text('foo'), 'bar baz'));
  const age = 'Strict-Transport-Security: max-age=31536000';
  for (const text of [
    `--header='${age}' --bar baz`,
    `--bar baz --header='${age}' --qux`,
    `--bar baz --header='${age}'`,
  ])
    it(`reads the header in ${text}`, () => assert.deepEqual(options(text).textList('header'), [age]));
  it('reads several headers', () => {
    const type = 'Content-Type: application/json; charset=utf-8';
    assert.deepEqual(options(`--header='${type},${age}'`).textList('header'), [type, age]);
  });
});
