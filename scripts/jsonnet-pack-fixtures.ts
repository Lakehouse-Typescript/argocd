/**
 * Packs the test cases of google/go-jsonnet and google/jsonnet into test/fixtures/jsonnet. See the README there.
 *
 * Usage: node scripts/jsonnet-pack-fixtures.ts /path/to/go-jsonnet /path/to/jsonnet-binary [upstream|benchmarks]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

/** One program with the result of the original implementation. */
interface Case {
  readonly name: string;
  /** The file to run. */
  readonly file: string;
  readonly fails: boolean;
  /** The output, or one output per file for `multi`. For programs that fail, the complete error text. */
  readonly expected: string | Record<string, string>;
  readonly multi?: boolean;
  readonly stringOutput?: boolean;
  readonly trailingNewline?: boolean;
  readonly extStr?: Record<string, string>;
  readonly extCode?: Record<string, string>;
  readonly tlaStr?: Record<string, string>;
  readonly tlaCode?: Record<string, string>;
}

interface Suite {
  /** Every file that a program may need, by path. Binary files are `{ base64 }`. */
  readonly files: Record<string, string | { base64: string }>;
  readonly cases: Case[];
}

interface Benchmark {
  readonly name: string;
  readonly source: string;
  readonly fails: boolean;
  /** SHA-256 of the output, or the complete error text. */
  readonly expected: string;
  /** Best of three runs of the original, including the start of the process. */
  readonly milliseconds: number;
}

const [checkout, binary, only] = process.argv.slice(2) as [string?, string?, string?];
if (checkout === undefined || binary === undefined) {
  console.error(
    'usage: node scripts/jsonnet-pack-fixtures.ts /path/to/go-jsonnet /path/to/jsonnet-binary [part]',
  );
  process.exit(2);
}
/** Address space for a run of the original, in KiB. */
const MEMORY_LIMIT_KB = 6_000_000;
const root = path.resolve(checkout);
const jsonnet = path.resolve(binary);

function readSource(file: string): string | { base64: string } {
  const bytes = readFileSync(file);
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : { base64: bytes.toString('base64') };
}

function run(
  directory: string,
  args: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  // Some of the programs make the original use memory without end, so it gets a limit.
  const command = ['-c', `ulimit -v ${MEMORY_LIMIT_KB}; exec "$0" "$@"`, jsonnet, ...args];
  const options = { cwd: directory, encoding: 'utf8', maxBuffer: 2 ** 28, timeout: 60_000 } as const;
  const result = spawnSync('bash', command, options);
  if (result.error) throw result.error;
  // The program prints a line feed behind the error, which already ends with one.
  return { ...result, stderr: result.stderr.replace(/\n$/, '') };
}

function flags(name: string, variables: Record<string, string> = {}): string[] {
  return Object.entries(variables).flatMap(([key, value]) => [name, `${key}=${value}`]);
}

/** Every source file below a directory. */
function collectFiles(directory: string): Suite['files'] {
  const files: Suite['files'] = {};
  for (const entry of readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort()) {
    const file = path.join(directory, entry);
    if (
      !statSync(file).isFile() ||
      /golden|linter|(^|\/)(BUILD|CMakeLists\.txt|README\.md)$|\.sh$/.test(entry)
    )
      continue;
    files[entry] = readSource(file);
  }
  return files;
}

// The tests of go-jsonnet itself come with expected outputs. The settings are those of main_test.go.

const EXT_VARS = {
  extStr: { stringVar: '2 + 2' },
  extCode: {
    codeVar: '3 + 3',
    errorVar: "error 'xxx'",
    staticErrorVar: ')',
    UndeclaredX: 'x',
    selfRecursiveVar: '[42, std.extVar("selfRecursiveVar")[0] + 1]',
    mutuallyRecursiveVar1: '[42, std.extVar("mutuallyRecursiveVar2")[0] + 1]',
    mutuallyRecursiveVar2: '[42, std.extVar("mutuallyRecursiveVar1")[0] + 1]',
  },
};

/** Runtime errors, and static errors, which begin with a location. */
const ERROR_TEXT = /^(?:RUNTIME ERROR: |\S+:(?:\d+:\d+|\(\d+:\d+\)-)\S* )/;

function packGoSuite(): Suite {
  const directory = path.join(root, 'testdata');
  const cases: Case[] = [];
  for (const file of readdirSync(directory).sort()) {
    if (!file.endsWith('.jsonnet')) continue;
    const name = file.slice(0, -'.jsonnet'.length);
    const golden = path.join(directory, `${name}.golden`);
    const multi = statSync(golden).isDirectory();
    const expected = multi
      ? Object.fromEntries(
          readdirSync(golden).map((entry) => [entry, readFileSync(path.join(golden, entry), 'utf8')]),
        )
      : readFileSync(golden, 'utf8');
    const text = typeof expected === 'string' ? expected : '';
    cases.push({
      name,
      file,
      fails: ERROR_TEXT.test(text),
      expected,
      ...(multi ? { multi } : {}),
      ...(name.endsWith('_string_output') ? { stringOutput: true } : {}),
      ...(name.includes('_no_newline') ? { trailingNewline: false } : {}),
      ...(name.startsWith('extvar_') ? EXT_VARS : {}),
    });
  }
  return { files: collectFiles(directory), cases };
}

// The other tests are run with the Go program. Where google/jsonnet has expected outputs, they must agree.

function packCppSuite(directory: string, settingsFor: (name: string) => Partial<Case>): Suite {
  const cases: Case[] = [];
  for (const file of readdirSync(directory).sort()) {
    if (!file.endsWith('.jsonnet')) continue;
    const settings = settingsFor(file);
    const { status, stdout, stderr } = run(directory, [
      '--max-trace',
      '0',
      ...flags('--ext-str', settings.extStr),
      ...flags('--ext-code', settings.extCode),
      ...flags('--tla-str', settings.tlaStr),
      ...flags('--tla-code', settings.tlaCode),
      file,
    ]);
    if (status !== 0 && status !== 1) {
      console.warn(`${file}: skipped, the original crashes`);
      continue;
    }
    const fails = status === 1;
    if (!fails) checkGolden(directory, file, stdout);
    cases.push({
      name: file.slice(0, -'.jsonnet'.length),
      file,
      fails,
      expected: fails ? stderr : stdout,
      ...settings,
    });
  }
  return { files: collectFiles(directory), cases };
}

function checkGolden(directory: string, file: string, output: string): void {
  let golden = 'true\n';
  try {
    golden = readFileSync(path.join(directory, `${file}.golden`), 'utf8');
  } catch {
    // Most tests only have to evaluate to true.
  }
  const normalize = (text: string): string => {
    try {
      return JSON.stringify(JSON.parse(text));
    } catch {
      return text;
    }
  };
  if (normalize(golden) !== normalize(output))
    console.warn(`${file}: go-jsonnet differs from the expected output`);
}

const TEST_VARIABLES = { str: { var1: 'test' }, code: { var2: '{x:1,y:2}' } };
const EXAMPLE_VARIABLES = { str: { prefix: 'Happy Hour ' }, code: { brunch: 'true' } };

function packSuites(): Record<string, Suite> {
  return {
    'go-jsonnet testdata': packGoSuite(),
    'jsonnet test_suite': packCppSuite(path.join(root, 'cpp-jsonnet/test_suite'), (file) =>
      file.startsWith('tla.')
        ? { tlaStr: TEST_VARIABLES.str, tlaCode: TEST_VARIABLES.code }
        : { extStr: TEST_VARIABLES.str, extCode: TEST_VARIABLES.code },
    ),
    'jsonnet examples': packCppSuite(path.join(root, 'cpp-jsonnet/examples'), () => ({
      extStr: EXAMPLE_VARIABLES.str,
      extCode: EXAMPLE_VARIABLES.code,
      tlaStr: EXAMPLE_VARIABLES.str,
      tlaCode: EXAMPLE_VARIABLES.code,
    })),
  };
}

function packBenchmarks(): Benchmark[] {
  const benchmarks: Benchmark[] = [];
  for (const directory of ['builtin-benchmarks', 'cpp-jsonnet/benchmarks', 'cpp-jsonnet/perf_tests']) {
    for (const file of readdirSync(path.join(root, directory)).sort()) {
      if (!file.endsWith('.jsonnet')) continue;
      let milliseconds = Number.POSITIVE_INFINITY;
      let result = run(path.join(root, directory), ['--max-trace', '0', file]);
      for (let i = 0; i < 3 && (result.status === 0 || result.status === 1); i++) {
        const start = performance.now();
        result = run(path.join(root, directory), ['--max-trace', '0', file]);
        milliseconds = Math.min(milliseconds, performance.now() - start);
      }
      if (result.status !== 0 && result.status !== 1) {
        console.warn(`${file}: skipped, the original crashes`);
        continue;
      }
      benchmarks.push({
        name: `${directory.split('/').at(-1)}/${file}`,
        source: readFileSync(path.join(root, directory, file), 'utf8'),
        fails: result.status === 1,
        expected:
          result.status === 1 ? result.stderr : createHash('sha256').update(result.stdout).digest('hex'),
        milliseconds: Math.round(milliseconds * 10) / 10,
      });
    }
  }
  return benchmarks;
}

function save(name: string, data: unknown): void {
  const target = path.join(import.meta.dirname, '../test/fixtures/jsonnet', name);
  writeFileSync(target, gzipSync(JSON.stringify(data), { level: 9 }));
  console.log(`${name}: ${statSync(target).size} bytes`);
}

if (only !== 'benchmarks') {
  const suites = packSuites();
  save('upstream.json.gz', suites);
  for (const [name, { cases }] of Object.entries(suites)) {
    const failing = cases.filter(({ fails }) => fails).length;
    console.log(`${name}: ${cases.length - failing} programs that succeed, ${failing} that fail`);
  }
}
if (only !== 'upstream') save('benchmarks.json.gz', packBenchmarks());
