import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ArgoError } from '../../src/errors.ts';
import {
  applicationSetFunctions,
  type FunctionMap,
  GoInt,
  GoSlice,
  goInt,
  goInt64,
  goTime,
  notificationFunctions,
  notificationHelpers,
  parseTemplate,
  sprigFunctions,
  stringMap,
  stringSlice,
} from '../../src/gotemplate/index.ts';
import { fromBytes, toCaller } from '../../src/gotemplate/text.ts';
import { Location, parseTime } from '../../src/gotemplate/time.ts';
import { parseYaml, stringifyYaml } from '../../src/yaml/index.ts';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The fields are described in test/fixtures/gotemplate/oracle/cases-main.go.txt. */
interface Case {
  readonly data?: Json;
  readonly t?: string;
  readonly d?: Json;
  readonly n?: string;
  readonly f?: string;
  readonly o?: readonly string[];
  readonly x?: readonly [string, string];
  readonly z?: string;
  readonly r?: string | { readonly base64: string };
  readonly e?: string;
}

const DIRECTORY = new URL('../fixtures/gotemplate/', import.meta.url);

const LIBRARIES: Readonly<Record<string, FunctionMap>> = {
  sprig: sprigFunctions(),
  appset: applicationSetFunctions({ parseYaml, stringifyYaml }),
  notify: notificationFunctions(),
  none: new Map(),
};

/** The Go types that JSON has no notation for. */
const TAGS: Readonly<Record<string, (value: never) => unknown>> = {
  $int: goInt,
  $int64: goInt64,
  $strings: stringSlice,
  $labels: (labels: Record<string, string>) => stringMap(Object.entries(labels)),
  $bytes: (text: string) =>
    new GoSlice(
      'uint8',
      [...Buffer.from(text)].map((byte) => new GoInt('uint8', byte)),
    ),
  $time: (text: string) => parseTime('2006-01-02T15:04:05Z07:00', text, Location.utc),
};

function convert(value: Json): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(convert);
  const entries = Object.entries(value);
  const [first] = entries;
  if (entries.length === 1 && first !== undefined && Object.hasOwn(TAGS, first[0])) {
    return TAGS[first[0]]!(first[1] as never);
  }
  return Object.fromEntries(entries.map(([key, item]) => [key, convert(item)]));
}

function run(fixture: Case, data: Json): Pick<Case, 'r' | 'e'> {
  const library = fixture.f ?? 'sprig';
  try {
    const template = parseTemplate(fixture.n ?? 't', fixture.t!, {
      functions: LIBRARIES[library]!,
      options: fixture.o ?? [],
      leftDelimiter: fixture.x?.[0] ?? '',
      rightDelimiter: fixture.x?.[1] ?? '',
      timeZone: fixture.z ?? 'UTC',
      // Far from the time the fixtures were made at: none may depend on the clock.
      now: () => new Date('2031-07-04T11:22:33Z'),
    });
    const input = convert(data);
    return {
      r: template.execute(library === 'notify' ? { ...(input as object), ...notificationHelpers() } : input),
    };
  } catch (error) {
    if (!(error instanceof ArgoError) || error.code !== 'TEMPLATE_FAILED') throw error;
    return { e: error.message };
  }
}

function expected({ r, e }: Case): Pick<Case, 'r' | 'e'> {
  if (e !== undefined) return { e };
  return { r: typeof r === 'object' ? toCaller(fromBytes(Buffer.from(r.base64, 'base64'))) : (r ?? '') };
}

for (const file of readdirSync(DIRECTORY).filter((name) => name.endsWith('.jsonl'))) {
  test(`${file}: output and errors are the ones of Go`, () => {
    let shared: Json = null;
    let count = 0;
    const differences: unknown[] = [];
    for (const line of readFileSync(new URL(file, DIRECTORY), 'utf8').split('\n')) {
      if (line === '') continue;
      const fixture = JSON.parse(line) as Case;
      if (fixture.t === undefined) {
        shared = fixture.data ?? null;
        continue;
      }
      count++;
      const go = expected(fixture);
      const own = run(fixture, fixture.d === undefined ? shared : fixture.d);
      if (go.e !== own.e || go.r !== own.r) differences.push({ template: fixture.t, go, own });
    }
    assert.deepEqual(differences.slice(0, 5), [], `${differences.length} of ${count} differ`);
    assert.ok(count > 0);
  });
}

test('goTime gives the same time as parsing', () => {
  const data = { at: goTime(new Date('2024-02-29T13:14:15.5Z')) };
  assert.equal(parseTemplate('t', '{{.at}}').execute(data), '2024-02-29 13:14:15.5 +0000 UTC');
});
