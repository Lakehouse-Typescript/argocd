import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type BuiltFile, buildUi } from '../../scripts/build-ui.ts';

describe('build of the user interface', () => {
  const directory = mkdtempSync(join(tmpdir(), 'argocd-ui-'));
  let files: BuiltFile[] = [];
  const read = (name: string): string => readFileSync(join(directory, name), 'utf8');
  before(async () => {
    writeFileSync(join(directory, 'left-over.js'), '');
    files = await buildUi(directory);
  });
  after(() => rmSync(directory, { recursive: true, force: true }));

  it('names files so that API servers let browsers keep them', () => {
    // The expression of `server/server.go`.
    for (const { name } of files.filter((file) => file.name.endsWith('.js')))
      assert.match(name, /^[\w-]+\.[0-9a-f]{20}(\.chunk)?\.js$/);
    assert.deepEqual(
      readdirSync(directory).sort(),
      [...files.map(({ name }) => name), 'icon.svg', 'index.html'].sort(),
    );
  });

  it('writes a page that works below any path', () => {
    const page = read('index.html');
    assert.equal(page.match(/<base href="(.*?)">/g)?.length, 1);
    const addresses = [...page.matchAll(/(?:src|href)="(.*?)"/g)].map(([, address = '']) => address);
    assert.deepEqual(
      addresses.filter((address) => address.startsWith('/')),
      ['/'],
    );
    assert.doesNotMatch(page, /<script(?! [^>]*src=)|<style| on\w+=/);
  });

  it('only refers to files that exist', () => {
    const names = new Set(files.map(({ name }) => name));
    for (const { name } of files)
      for (const [reference] of read(name).matchAll(/\b[\w-]+\.[0-9a-f]{20}\.(?:js|css)\b/g))
        assert.ok(names.has(reference));
  });

  it('gives the same names for the same source', async () => {
    const again = await buildUi(directory);
    assert.deepEqual(again, files);
  });

  it('loads nothing from other sites', () => {
    for (const { name } of files) assert.doesNotMatch(read(name), /@import|url\(["']?(?:https?:)?\/\//);
  });

  it('stays small', () => {
    const sizeOf = (of: readonly BuiltFile[]): number => of.reduce((sum, { size }) => sum + size, 0) / 1024;
    assert.ok(sizeOf(files.filter(({ isInitial }) => isInitial)) < 150);
    assert.ok(sizeOf(files) < 400);
  });
});
