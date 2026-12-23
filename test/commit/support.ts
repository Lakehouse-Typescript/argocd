/** What the tests of the commit server share. */
import type { OracleAnswer, OracleCall } from '../../scripts/oracle.ts';
import { errorMessage } from '../../src/errors.ts';
import { originalAnswers } from '../support/conformance.ts';

const ORACLE = process.env.HYDRATOR_ORACLE ?? '/opt/oracle/bin/oracle-hydrator';

/** Answers of the original to calls of `oracle-hydrator`; recorded ones unless `RECORD` or `SEED` is set. */
export const askOriginal = (name: string, op: string, calls: readonly unknown[]): OracleAnswer[] =>
  originalAnswers(
    name,
    calls.map((p): OracleCall => ({ op, p })),
    ORACLE,
  );

/** The outcome of some work in the shape of an oracle's answer. */
export async function answerOf(work: () => unknown): Promise<OracleAnswer> {
  try {
    return { result: await work() };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}
