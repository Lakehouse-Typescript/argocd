/**
 * Checks the package as its users get it: packs it, installs it into an empty project, compiles the examples of the
 * documentation with strict types, loads the library, and starts every program. Build first.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { programNames } from '../src/programs/index.ts';

const ROOT = join(import.meta.dirname, '..');
const DOCUMENTS = ['README.md', 'docs/sdk.md'];

const project = mkdtempSync(join(tmpdir(), 'argocd-package-'));
const run = (command: string, args: readonly string[], cwd = project): string =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

/** The examples in TypeScript of a document. */
const examplesOf = (document: string): string[] =>
  [...readFileSync(join(ROOT, document), 'utf8').matchAll(/^```ts\n(.*?)^```$/gms)].map(
    ([, code = '']) => code,
  );

try {
  const [packed] = JSON.parse(
    run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', project], ROOT),
  ) as { filename: string; size: number; files: { path: string }[] }[];
  assert.ok(packed);
  const paths = new Set(packed.files.map(({ path }) => path));
  // The program that Git asks for passwords is made of separate files, and the server serves the user interface.
  for (const path of ['askpass-client.js', 'askpass-call.js'].map((name) => `dist/git/${name}`))
    assert.ok(paths.has(path), `${path} is missing`);
  assert.ok(paths.has('dist/ui/index.html'), 'the user interface is missing');
  const unwanted = [...paths].filter((path) => /^(src|test|scripts)\/|\.(map|tsbuildinfo)$/.test(path));
  assert.deepEqual(unwanted, []);

  writeFileSync(join(project, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', join(project, packed.filename)]);

  const examples = join(project, 'examples');
  mkdirSync(examples);
  let count = 0;
  for (const document of DOCUMENTS)
    for (const code of examplesOf(document)) writeFileSync(join(examples, `example-${++count}.ts`), code);
  assert.ok(count >= DOCUMENTS.length);
  const compilerOptions = {
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    noPropertyAccessFromIndexSignature: true,
    noUnusedLocals: true,
    skipLibCheck: false,
    noEmit: true,
    target: 'es2024',
    lib: ['es2024', 'esnext.disposable'],
    module: 'nodenext',
    types: ['node'],
    typeRoots: [join(ROOT, 'node_modules/@types')],
  };
  writeFileSync(
    join(project, 'tsconfig.json'),
    JSON.stringify({ compilerOptions, include: ['examples/*.ts'] }),
  );
  run(join(ROOT, 'node_modules/.bin/tsc'), ['--project', project]);

  const names = run('node', [
    '--input-type=module',
    '--eval',
    'import * as all from "argocd-typescript"; console.log(Object.keys(all).join(" "))',
  ]);
  assert.match(names, /\bArgoCd ArgoCdClient ArgoError\b/);

  const program = join(project, 'node_modules/.bin/argocd-typescript');
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  assert.ok(run(program, ['version', '--client', '--short']).includes(version));
  for (const name of ['serve', ...programNames])
    assert.match(run(program, [name, '--help']), /^Usage:/m, name);
  const size = (packed.size / 1e6).toFixed(1);
  console.log(`The package works: ${size} MB, ${paths.size} files, ${count} examples.`);
} finally {
  rmSync(project, { recursive: true, force: true });
}
