/**
 * Conformance fixtures: answers of the original Argo CD (or of the Go library it uses) to a fixed list of calls.
 *
 * `RECORD=1 node --test ...` asks the Go oracle again and rewrites the fixture; otherwise the recorded answers are
 * used. The calls are stored with the answers, so a changed case without a new recording fails loudly.
 *
 * `SEED=7 node --test ...` generates other random cases and asks the oracle without touching the fixtures.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { askOracle, type OracleAnswer, type OracleCall } from '../../scripts/oracle.ts';
import { parseJson, stringifyJson } from '../../src/json/index.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');

type Recording = { callsSha256: string; answers: OracleAnswer[] };

/** Seed for generated cases. */
export const SEED = Number(process.env.SEED ?? 42);

/** Returns the original's answer to every call, in order. `binary` selects another oracle than the default one. */
export function originalAnswers(name: string, calls: readonly OracleCall[], binary?: string): OracleAnswer[] {
  if (process.env.SEED) return askOracle(calls, binary);
  const file = join(FIXTURES, `${name}.json.gz`);
  const callsSha256 = createHash('sha256').update(stringifyJson(calls)).digest('hex');
  if (process.env.RECORD) {
    const answers = askOracle(calls, binary);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, gzipSync(stringifyJson({ callsSha256, answers }), { level: 9 }));
    return answers;
  }
  if (!existsSync(file)) throw new Error(`missing fixture ${file}: run the test with RECORD=1`);
  const recording = parseJson(gunzipSync(readFileSync(file)).toString('utf8')) as Recording;
  if (recording.callsSha256 !== callsSha256) {
    throw new Error(
      `the cases of ${name} changed since the fixture was recorded: run the test with RECORD=1`,
    );
  }
  return recording.answers;
}

/** A small deterministic random generator (mulberry32), so that generated cases are the same on every run. */
export class Random {
  #state: number;

  constructor(seed: number) {
    this.#state = seed;
  }

  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.#state ^ (this.#state >>> 15), 1 | this.#state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(max: number): number {
    return Math.floor(this.next() * max);
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }
}
