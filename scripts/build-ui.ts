/**
 * Builds the user interface into `dist/ui`, or into the directory that is given as an argument.
 *
 * Every script and style sheet has a hash of its content in its name, in the form that API servers of Argo CD know as
 * never changing: `name.<20 hexadecimal digits>.js`.
 */
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BuildOptions, build, type Metafile } from 'esbuild';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCE = join(ROOT, 'src/ui');
/** The names that esbuild gives: `name-HASH.js`. */
const BUILT_NAME = /\b([\w-]+)-([A-Z0-9]{8})\.(js|css)\b/g;

/** One written file. */
export interface BuiltFile {
  readonly name: string;
  readonly size: number;
  /** Whether every visit loads it, in contrast to the parts that are loaded on demand. */
  readonly isInitial: boolean;
}

/** Bundles the user interface and returns what was written. */
export async function buildUi(target: string, { isDevelopment = false } = {}): Promise<BuiltFile[]> {
  const shared = {
    absWorkingDir: ROOT,
    outdir: target,
    entryNames: '[name]-[hash]',
    chunkNames: '[name]-[hash]',
    bundle: true,
    platform: 'browser',
    target: ['chrome123', 'firefox128', 'safari17.5'],
    minify: !isDevelopment,
    legalComments: 'none',
    charset: 'utf8',
    write: false,
    metafile: true,
  } satisfies BuildOptions;
  const program = await build({
    ...shared,
    entryPoints: [join(SOURCE, 'main.tsx'), join(SOURCE, 'styles/main.css')],
    splitting: true,
    format: 'esm',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    inject: [join(SOURCE, 'buffer.tsx')],
  });
  // Modules run after the page was drawn. This one has to run before, so it can not share code with the others.
  const theme = await build({ ...shared, entryPoints: [join(SOURCE, 'theme.tsx')], format: 'iife' });
  // The names of esbuild depend on the content of a file and of all files that it loads, so they can be replaced one
  // by one without a new round for the files that contain them.
  const rename = (name: string): string =>
    name.replace(
      BUILT_NAME,
      (_, stem: string, hash: string, extension: string) =>
        `${stem}.${createHash('sha256').update(`${stem}-${hash}`).digest('hex').slice(0, 20)}.${extension}`,
    );
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const initial = new Set([...initialFiles(program.metafile), ...initialFiles(theme.metafile)]);
  const files = [...program.outputFiles, ...theme.outputFiles].map(({ path, text }) => {
    const name = rename(basename(path));
    const content = rename(text);
    writeFileSync(join(target, name), content);
    return { name, size: Buffer.byteLength(content), isInitial: initial.has(basename(path)) };
  });
  const find = (stem: string, extension: string): string => {
    const file = files.find(({ name }) => name.startsWith(`${stem}.`) && name.endsWith(`.${extension}`));
    if (!file) throw new Error(`${stem}.${extension} was not built`);
    return file.name;
  };
  const tags = [
    `<script src="${find('theme', 'js')}"></script>`,
    `<link rel="stylesheet" href="${find('main', 'css')}" />`,
    `<script type="module" src="${find('main', 'js')}"></script>`,
  ];
  // The template has another name than the page, so that nobody takes the sources for something that can be served.
  const page = readFileSync(join(SOURCE, 'page.html'), 'utf8');
  writeFileSync(join(target, 'index.html'), page.replace('<!-- assets -->', tags.join('\n    ')));
  cpSync(join(SOURCE, 'icon.svg'), join(target, 'icon.svg'));
  return files;
}

/** The files that the page needs before it shows anything. */
function initialFiles({ outputs }: Metafile): Set<string> {
  const found = new Set<string>();
  const visit = (path: string): void => {
    if (found.has(basename(path))) return;
    found.add(basename(path));
    for (const { path: next, kind } of outputs[path]?.imports ?? [])
      if (kind === 'import-statement') visit(next);
  };
  for (const [path, { entryPoint }] of Object.entries(outputs))
    if (entryPoint && /(?:main\.(?:tsx|css)|theme\.tsx)$/.test(entryPoint)) visit(path);
  return found;
}

if (import.meta.main) {
  const files = await buildUi(process.argv[2] ?? join(ROOT, 'dist/ui'), {
    isDevelopment: process.env.NODE_ENV === 'development',
  });
  const kilobytes = (size: number): string => `${(size / 1024).toFixed(1).padStart(7)} KB`;
  for (const { name, size, isInitial } of files.toSorted((a, b) => b.size - a.size))
    process.stdout.write(`${kilobytes(size)}  ${name}${isInitial ? '  (always loaded)' : ''}\n`);
  const sum = (of: BuiltFile[]): number => of.reduce((total, { size }) => total + size, 0);
  process.stdout.write(`${kilobytes(sum(files.filter(({ isInitial }) => isInitial)))}  always loaded\n`);
  process.stdout.write(`${kilobytes(sum(files))}  in all\n`);
}
