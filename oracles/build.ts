/**
 * Builds the programs that answer calls with the code of the original, which record the test data and generate code.
 *
 *   ARGO_CD=<checkout of argo-cd v3.6.7> node oracles/build.ts [--output <directory>] [name...]
 *
 * Every directory here is one program. Without names, all are built. The checkout stays as it is: files of `overlay/`
 * and `patches/` give access to what the original does not export, and take out randomness.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const VERSION = '3.6.7';
const HERE = import.meta.dirname;
const MODULE = 'github.com/argoproj/argo-cd';

interface Program {
  /** The directories in `overlay/` and `patches/` that it needs. */
  readonly overlays?: readonly string[];
  readonly flags?: readonly string[];
  /** Built in the checkout, from this package. */
  readonly original?: string;
}

/** What the release has compiled in. */
const RELEASE = [
  `${MODULE}/v3/common.version=${VERSION}`,
  `${MODULE}/v3/common.buildDate=2026-12-15T17:39:45Z`,
  `${MODULE}/v3/common.gitCommit=803c55c4f03d8800ec228b9c24dd302c23df2ec1`,
  `${MODULE}/v3/common.gitTreeState=clean`,
  `${MODULE}/v3/common.kubectlVersion=v0.37.0`,
];
const release = ['-ldflags', RELEASE.map((value) => `-X ${value}`).join(' ')];

/** Programs that need more than their directory. */
const SPECIAL: Readonly<Record<string, Program>> = {
  argocd: { original: './cmd', flags: release },
  // With a small user interface in place of the real one, which would have to be built first.
  'argocd-ui': { original: './cmd', flags: release, overlays: ['ui'] },
  'oracle-applicationset': { overlays: ['applicationset'] },
  'oracle-cluster': { overlays: ['cluster'] },
  'oracle-controller': { overlays: ['sync', 'controller'] },
  'oracle-hydrator': { overlays: ['hydrator'] },
  // It replaces the resolver of the DNS package of Go.
  'oracle-notifications': { flags: ['-ldflags', '-checklinkname=0'] },
  'oracle-policy': { overlays: ['policy'] },
  'oracle-sync': { overlays: ['sync'] },
};

/** Directories with code that the programs share, or that is no program. */
const NOT_PROGRAMS = new Set(['overlay', 'patches', 'simcluster']);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { output: { type: 'string', default: '/opt/oracle/bin' } },
});
const checkout = process.env['ARGO_CD'] ?? '';
if (!existsSync(join(checkout, 'gitops-engine/go.mod')))
  throw new Error(`ARGO_CD must be the directory with the source of Argo CD v${VERSION}`);
const argoCd = resolve(checkout);

/** The programs by the names of their files: `generate-…` write code, `oracle-…` answer calls. */
const directories = new Map(
  readdirSync(HERE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !NOT_PROGRAMS.has(entry.name))
    .map(({ name }) => [/^(generate|policy-record)/.test(name) ? name : `oracle-${name}`, name] as const),
);
const known = ['argocd', 'argocd-ui', ...directories.keys()];
const names = positionals.length > 0 ? positionals : known;
const unknown = names.filter((name) => !known.includes(name));
if (unknown.length > 0) throw new Error(`unknown: ${unknown.join(', ')}. There are ${known.join(', ')}.`);

const work = mkdtempSync(join(tmpdir(), 'oracles-'));
try {
  writeModule();
  mkdirSync(values.output, { recursive: true });
  for (const name of names) {
    const started = Date.now();
    build(name, SPECIAL[name] ?? {});
    console.log(`${name} (${Math.round((Date.now() - started) / 1000)} s)`);
  }
} finally {
  rmSync(work, { recursive: true });
}

/** The module of the programs: the requirements of the original, and its source instead of a release. */
function writeModule(): void {
  const text = readFileSync(join(argoCd, 'go.mod'), 'utf8')
    .replace(/^module .*/m, 'module oracle')
    .replace(/^replace .*gitops-engine.*$/m, '');
  const own = [
    `require ${MODULE}/v3 v${VERSION}`,
    `replace ${MODULE}/v3 => ${argoCd}`,
    `replace ${MODULE}/gitops-engine/v3 => ${join(argoCd, 'gitops-engine')}`,
  ];
  writeFileSync(join(work, 'go.mod'), `${text}\n${own.join('\n')}\n`);
  cpSync(join(argoCd, 'go.sum'), join(work, 'go.sum'));
}

function build(name: string, { overlays = [], flags = [], original }: Program): void {
  const args = ['build', '-o', join(resolve(values.output), name), ...flags];
  if (overlays.length > 0) args.push('-overlay', writeOverlay(name, overlays));
  if (original === undefined) args.push('-mod=mod', `-modfile=${join(work, 'go.mod')}`);
  args.push(original ?? `./${directories.get(name)}`);
  const env = { ...process.env, CGO_ENABLED: '0', GOFLAGS: '' };
  execFileSync('go', args, { cwd: original === undefined ? HERE : argoCd, env, stdio: 'inherit' });
}

/** Writes the file that tells Go which files of the checkout to replace or to add. */
function writeOverlay(name: string, overlays: readonly string[]): string {
  const replace: Record<string, string> = {};
  const patched = join(work, name);
  for (const overlay of overlays) {
    const added = join(HERE, 'overlay', overlay);
    for (const file of filesIn(added)) replace[join(argoCd, relative(added, file))] = file;
    const patches = join(HERE, 'patches', overlay);
    if (!existsSync(patches)) continue;
    for (const patch of filesIn(patches)) {
      const [, path = ''] = /^\+\+\+ b\/(\S+)/m.exec(readFileSync(patch, 'utf8')) ?? [];
      const target = join(patched, path);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(join(argoCd, path), target);
      execFileSync('git', ['apply', patch], { cwd: patched, stdio: 'inherit' });
      replace[join(argoCd, path)] = target;
    }
  }
  const file = join(work, `${name}.json`);
  writeFileSync(file, JSON.stringify({ Replace: replace }));
  return file;
}

function filesIn(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}
