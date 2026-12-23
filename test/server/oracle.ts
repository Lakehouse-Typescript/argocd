/** The oracle for the API server: the original's functions behind JSON lines. */
import type { OracleAnswer, OracleCall } from '../../scripts/oracle.ts';
import { originalAnswers } from '../support/conformance.ts';

/** The original's answers to the calls, recorded in `test/fixtures/server`. */
export const serverAnswers = (name: string, calls: readonly OracleCall[]): OracleAnswer[] =>
  originalAnswers(`server/${name}`, calls, '/opt/oracle/bin/oracle-api-server');
