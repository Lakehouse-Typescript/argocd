/**
 * Compares the Lua interpreter with the original. See test/fixtures/lua/README.md for how to build the oracle.
 *
 *   node scripts/lua-differential.ts record ORACLE            writes the fixtures of test/lua/differential.test.ts
 *   node scripts/lua-differential.ts fuzz ORACLE SEED COUNT   compares COUNT random programs of each kind
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { ResourceOverrides } from '../src/lua/index.ts';
import { toValidUtf8 } from '../src/lua/value.ts';
import { ARGO_CALLS } from '../test/lua/argo-calls.ts';
import {
  type ArgoCall,
  FIXTURES,
  type Outcome,
  type Program,
  readPrograms,
  runProgram,
  withoutAddresses,
} from '../test/lua/support.ts';
import { randomPatternPrograms, randomPrograms } from './lua-random-programs.ts';

process.env.TZ = 'UTC';
const [mode, oracle, seed = '1', count = '1000'] = process.argv.slice(2);
if (oracle === undefined || (mode !== 'record' && mode !== 'fuzz')) {
  console.error('usage: node scripts/lua-differential.ts record|fuzz ORACLE [SEED COUNT]');
  process.exit(2);
}

const BATCH = 100;

/** Asks the original, which has no memory limit of its own, in small batches. */
function ask(requests: unknown[]): Outcome[] {
  const outcomes: Outcome[] = [];
  for (let i = 0; i < requests.length; i += BATCH) {
    const run = spawnSync('/bin/sh', ['-c', 'ulimit -v 6000000 && exec "$0"', oracle!], {
      input: JSON.stringify(requests.slice(i, i + BATCH)),
      timeout: 60_000,
      maxBuffer: 1 << 28,
    });
    if (run.status !== 0) {
      throw new Error(`the oracle failed: ${String(run.stderr).slice(0, 2000)}`);
    }
    for (const { error, result = null } of JSON.parse(String(run.stdout)) as Outcome[]) {
      // An ArgoError holds text, so invalid UTF-8 in a message is replaced.
      outcomes.push(error === undefined ? { result } : { error: toValidUtf8(error) });
    }
  }
  return outcomes;
}

function toRequest(call: ArgoCall): unknown {
  const { object, ...request } = call;
  return {
    ...request,
    obj: object,
    ...('parameters' in call && { params: Object.entries(call.parameters ?? {}) }),
    ...('overrides' in call && { overrides: toGoOverrides(call.overrides) }),
  };
}

function toGoOverrides(overrides: ResourceOverrides): unknown {
  return Object.fromEntries(
    Object.entries(overrides).map(([key, { healthLua, useOpenLibs, actions }]) => [
      key,
      {
        'health.lua': healthLua,
        'health.lua.useOpenLibs': useOpenLibs,
        actions: actions && JSON.stringify(actions),
      },
    ]),
  );
}

/** Programs for which the original ends with an internal error of Go are of no use. */
const isCrash = (outcome: Outcome): boolean =>
  /nil pointer|interface conversion|slice bounds|index out of range|GOPANIC/.test(JSON.stringify(outcome));

function write(name: string, value: unknown): void {
  writeFileSync(path.join(FIXTURES, name), gzipSync(JSON.stringify(withoutAddresses(value)), { level: 9 }));
}

function record(): void {
  const programs: Record<string, Record<string, Outcome>> = {};
  let total = 0;
  for (const [file, list] of readPrograms()) {
    const outcomes = ask(list);
    programs[file] = Object.fromEntries(list.map(({ name }, i) => [name, outcomes[i]!]));
    total += list.length;
    if (Object.keys(programs[file]).length !== list.length) {
      throw new Error(`${file} uses a name twice`);
    }
  }
  write('programs.json.gz', programs);

  const answers = ask(ARGO_CALLS.map(toRequest)).map((answer, i) =>
    // Go writes an empty list of scripts as null.
    ARGO_CALLS[i]!.kind === 'discoveryScripts' && answer.result === null ? { result: [] } : answer,
  );
  write('calls.json.gz', Object.fromEntries(ARGO_CALLS.map(({ name }, i) => [name, answers[i]!])));

  const random = [...randomPrograms(1, 500), ...randomPatternPrograms(1, 1000)];
  const results = ask(random);
  const usable = random
    .map(({ script }, i) => [script, results[i]!] as const)
    .filter(([, outcome]) => !isCrash(outcome));
  write('random.json.gz', usable);
  console.log(`${total} programs, ${answers.length} calls, ${usable.length} random programs`);
}

function fuzz(): void {
  const programs: Program[] = [
    ...randomPrograms(Number(seed), Number(count)),
    ...randomPatternPrograms(Number(seed), Number(count)),
  ];
  let crashes = 0;
  let differences = 0;
  ask(programs).forEach((expected, i) => {
    const program = programs[i]!;
    const actual = runProgram(program);
    if (isCrash(expected)) {
      crashes++;
    } else if (!isDeepStrictEqual(withoutAddresses(actual), withoutAddresses(expected))) {
      if (++differences <= 3) {
        console.log(
          `${program.script}\n--- expected ${JSON.stringify(expected)}\n--- actual ${JSON.stringify(actual)}\n`,
        );
      }
    }
  });
  console.log(`${programs.length} programs, ${differences} differences, ${crashes} crashes of the original`);
}

if (mode === 'record') {
  record();
} else {
  fuzz();
}
