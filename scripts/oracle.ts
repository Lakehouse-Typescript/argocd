/**
 * Runs the Go oracle: a small program linked against the original Argo CD v3.6.7 packages. Only used to
 * regenerate fixtures; the tests read the recorded answers. See test/fixtures/README.md.
 */
import { spawnSync } from 'node:child_process';
import { parseJson, stringifyJson } from '../src/json/index.ts';

export type OracleCall = { op: string; p: unknown };
export type OracleAnswer = { result?: unknown; error?: string };

/** Sends every call to an oracle binary (default `ORACLE` or `/opt/oracle/bin/oracle-values`) and returns its answers. */
export function askOracle(
  calls: readonly OracleCall[],
  binary = process.env.ORACLE ?? '/opt/oracle/bin/oracle-values',
): OracleAnswer[] {
  const input = calls.map((call) => `${stringifyJson(call)}\n`).join('');
  const run = spawnSync(binary, { input, maxBuffer: 1 << 30 });
  if (run.status !== 0) throw new Error(`oracle failed: ${run.stderr}`);
  const lines = run.stdout.toString('utf8').split('\n').filter(Boolean);
  if (lines.length !== calls.length)
    throw new Error(`oracle: ${lines.length} answers for ${calls.length} calls`);
  return lines.map((line) => parseJson(line) as OracleAnswer);
}
