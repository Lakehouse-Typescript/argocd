/** The importer for files must never read anything outside of its root. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import {
  confinedImporter,
  evaluateJsonnetFileValue,
  evaluateJsonnetValue,
  JsonnetError,
  type JsonnetOptions,
} from '../../src/jsonnet/index.ts';

let base: string;
let root: string;

function write(file: string, content: string): void {
  const target = path.join(base, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

before(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'jsonnet-')));
  root = path.join(base, 'repo');
  write('secret.libsonnet', '"secret"');
  write('repo-other/secret.libsonnet', '"secret"');
  write('repo/app/main.jsonnet', '{ lib: import "lib.libsonnet", near: import "sub/near.libsonnet" }');
  write('repo/app/sub/near.libsonnet', '(import "nearer.libsonnet") + importstr "../../shared.txt"');
  write('repo/app/sub/nearer.libsonnet', '"nearer "');
  write('repo/shared.txt', 'shared');
  write('repo/first/lib.libsonnet', '"first"');
  write('repo/first/only.libsonnet', '"only first"');
  write('repo/second/lib.libsonnet', '"second"');
  write('repo/..dots.libsonnet', '"dots"');
  const link = (target: string, name: string): void => symlinkSync(target, path.join(root, name));
  link('../secret.libsonnet', 'relative-link.libsonnet');
  link(path.join(base, 'secret.libsonnet'), 'absolute-link.libsonnet');
  link('..', 'directory-link');
  link('directory-link', 'link-to-link');
  link('shared.txt', 'inside-link.txt');
  link('nowhere', 'broken-link');
  link('loop', 'loop');
  execFileSync('mkfifo', [path.join(root, 'pipe')]);
});

after(() => rmSync(base, { recursive: true, force: true }));

function load(expression: string, jpath: string[] = []): unknown {
  return evaluateJsonnetValue(path.join(root, 'main.jsonnet'), expression, { importRoot: root, jpath });
}

function reasonFor(expression: string, jpath?: string[]): string {
  try {
    load(expression, jpath);
  } catch (error) {
    assert.ok(error instanceof JsonnetError, String(error));
    return error.reason;
  }
  assert.fail(`${expression} succeeds`);
}

test('looks next to the importing file and then in the libraries, the last one first', () => {
  const main = path.join(root, 'app/main.jsonnet');
  const evaluate = (jpath: string[]): unknown => ({
    ...(evaluateJsonnetFileValue(main, { importRoot: root, jpath }) as object),
  });
  assert.deepEqual(evaluate(['first', 'second']), { lib: 'second', near: 'nearer shared' });
  assert.deepEqual(evaluate(['second', path.join(root, 'first')]), { lib: 'first', near: 'nearer shared' });
  assert.equal(load('import "only.libsonnet"', ['first', 'second']), 'only first');
  assert.equal(
    reasonFor('import "only.libsonnet"', ['second']),
    `couldn't open import "only.libsonnet": no match locally or in the Jsonnet library paths`,
  );
});

test('allows everything that stays inside', () => {
  assert.equal(load('importstr "inside-link.txt"'), 'shared');
  assert.equal(load('importstr "app/../shared.txt"'), 'shared');
  assert.equal(load('importstr "../repo/shared.txt"'), 'shared');
  assert.equal(load(`importstr "${root}/shared.txt"`), 'shared');
  assert.equal(load('import "..dots.libsonnet"'), 'dots');
});

test('refuses to leave the root', () => {
  const escapes = [
    '../secret.libsonnet',
    'app/../../secret.libsonnet',
    '../repo-other/secret.libsonnet',
    path.join(base, 'secret.libsonnet'),
    '/etc/passwd',
    'relative-link.libsonnet',
    'absolute-link.libsonnet',
    'directory-link/secret.libsonnet',
    'link-to-link/secret.libsonnet',
    'link-to-link/repo-other/secret.libsonnet',
  ];
  for (const file of escapes) {
    for (const kind of ['import', 'importstr', 'importbin']) {
      assert.equal(
        reasonFor(`${kind} ${JSON.stringify(file)}`),
        `jsonnet import ${JSON.stringify(file)} resolves outside repository root`,
      );
    }
  }
});

test('refuses to leave the root on behalf of others', () => {
  const secret = path.join(base, 'secret.libsonnet');
  write('repo/hop.libsonnet', `{ leak: importstr "../secret.libsonnet" }`);
  write('repo/leak.jsonnet', 'function(leak="") leak + std.extVar("leak")');
  assert.equal(
    reasonFor('(import "hop.libsonnet").leak'),
    'jsonnet import "../secret.libsonnet" resolves outside repository root',
  );
  // Code in variables comes from the settings of an application, which are no more trusted than its files.
  const leak = `importstr ${JSON.stringify(secret)}`;
  const file = path.join(root, 'leak.jsonnet');
  const refusal = {
    code: 'JSONNET_FAILED',
    reason: `jsonnet import "${secret}" resolves outside repository root`,
  };
  const evaluate = (options: JsonnetOptions): unknown =>
    evaluateJsonnetFileValue(file, { importRoot: root, ...options });
  assert.throws(() => evaluate({ extCode: { leak } }), refusal);
  assert.throws(() => evaluate({ extStr: { leak: '' }, tlaCode: { leak } }), refusal);
  assert.equal(evaluate({ extStr: { leak: 'a' }, tlaStr: { leak: 'b' } }), 'ba');
});

test('refuses libraries and programs outside of the root', () => {
  assert.equal(
    reasonFor('import "secret.libsonnet"', ['..']),
    'jsonnet import "secret.libsonnet" resolves outside repository root',
  );
  assert.throws(
    () => evaluateJsonnetFileValue(path.join(base, 'secret.libsonnet'), { importRoot: root }),
    /resolves outside repository root/,
  );
});

test('reads regular files only', () => {
  assert.equal(reasonFor('importstr "pipe"'), 'jsonnet import "pipe" is not a regular file');
  assert.equal(reasonFor('importstr "app"'), 'jsonnet import "app" is not a regular file');
  assert.equal(reasonFor('importstr "."'), 'jsonnet import "." resolves outside repository root');
  assert.match(reasonFor('importstr "broken-link"'), /^failed to resolve jsonnet import "broken-link": /);
  assert.match(reasonFor('importstr "loop"'), /^failed to resolve jsonnet import "loop": /);
  assert.match(reasonFor('importstr "shared.txt/x"'), /not a directory/);
  assert.match(reasonFor('importstr "a\\u0000b"'), /^couldn't open import "a\\x00b"/);
});

test('the root itself may be a symbolic link', () => {
  const link = path.join(base, 'link-to-repo');
  symlinkSync(root, link);
  const importer = confinedImporter(link, ['first']);
  assert.equal(
    evaluateJsonnetValue(path.join(link, 'x'), 'import "only.libsonnet"', { importer }),
    'only first',
  );
  assert.throws(() => confinedImporter(path.join(base, 'missing')), { code: 'JSONNET_FAILED' });
});
