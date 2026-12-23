/** Runs the packed test cases of go-jsonnet and jsonnet. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { stringifyJson } from '../../src/json/index.ts';
import {
  evaluateJsonnet,
  evaluateJsonnetMulti,
  JsonnetError,
  type JsonnetImporter,
  type NativeFunction,
} from '../../src/jsonnet/index.ts';

export interface UpstreamCase {
  readonly name: string;
  readonly file: string;
  readonly fails: boolean;
  readonly expected: string | Record<string, string>;
  readonly multi?: boolean;
  readonly stringOutput?: boolean;
  readonly trailingNewline?: boolean;
  readonly extStr?: Record<string, string>;
  readonly extCode?: Record<string, string>;
  readonly tlaStr?: Record<string, string>;
  readonly tlaCode?: Record<string, string>;
}

export interface UpstreamSuite {
  readonly files: Record<string, string | { base64: string }>;
  readonly cases: readonly UpstreamCase[];
}

/** Reads a fixture that scripts/jsonnet-pack-fixtures.ts has written. */
export function loadFixture<T>(name: string): T {
  const file = path.join(import.meta.dirname, '../fixtures/jsonnet', name);
  return JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as T;
}

/** Name of the suite whose programs are called `testdata/<name>`, and whose errors are printed with source code. */
export const GO_SUITE = 'go-jsonnet testdata';

/** The native functions that main_test.go of go-jsonnet defines. */
const NATIVE_FUNCTIONS: NativeFunction[] = [
  { name: 'jsonToString', parameters: ['x'], call: (x) => stringifyJson(x) },
  {
    name: 'nativeError',
    parameters: [],
    call: () => {
      throw new Error('native function error');
    },
  },
  {
    name: 'nativePanic',
    parameters: [],
    call: () => {
      throw new Error('native function "nativePanic" panicked: native function panic');
    },
  },
];

/** Finds files like the default importer of go-jsonnet. */
function fileImporter(files: ReadonlyMap<string, string | Uint8Array>): JsonnetImporter {
  return {
    load(from, requested) {
      const found = path.posix.join(from.slice(0, from.lastIndexOf('/') + 1), requested).replace(/\/$/, '');
      const data = files.get(found);
      if (data !== undefined) return { path: found, data };
      if ([...files.keys()].some((file) => file.startsWith(`${found}/`))) {
        throw new Error(`read ${found}: is a directory`);
      }
      throw new Error(
        `couldn't open import ${JSON.stringify(requested)}: no match locally or in the Jsonnet library paths`,
      );
    },
  };
}

/** What a program produced, in the form of {@link UpstreamCase.expected}. */
export interface Outcome {
  readonly fails: boolean;
  readonly output: string | Record<string, string>;
}

/** Returns a function that runs the cases of a suite. */
export function createRunner(name: string, suite: UpstreamSuite): (test: UpstreamCase) => Outcome {
  const isGoSuite = name === GO_SUITE;
  const files = new Map<string, string | Uint8Array>();
  for (const [file, content] of Object.entries(suite.files)) {
    const data = typeof content === 'string' ? content : Buffer.from(content.base64, 'base64');
    files.set(isGoSuite ? `testdata/${file}` : file, data);
  }
  const importer = fileImporter(files);
  return (test) => {
    const filename = isGoSuite ? `testdata/${test.name}` : test.file;
    const snippet = suite.files[test.file] as string;
    const { multi = false, name: _, file: _file, fails: _fails, expected: _expected, ...settings } = test;
    const options = { ...settings, importer, nativeFunctions: NATIVE_FUNCTIONS, deadlineMs: 20_000 };
    try {
      const output = multi
        ? Object.fromEntries(evaluateJsonnetMulti(filename, snippet, options))
        : evaluateJsonnet(filename, snippet, options);
      return { fails: false, output };
    } catch (error) {
      if (!(error instanceof JsonnetError)) throw error;
      const text = isGoSuite
        ? `${error.format({ pretty: true, maxTrace: 9 })}\n`
        : error.format({ maxTrace: 0 });
      return { fails: true, output: multi ? { error: text } : text };
    }
  };
}
