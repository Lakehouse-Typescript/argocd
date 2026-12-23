/** What the command line programs need from the process that runs them. */
import type { Readable, Writable } from 'node:stream';
import type { Environment } from '../env.ts';
import type { StartServer } from './headless.ts';

/** The world around a command. Tests give their own. */
export interface CliIo {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
  readonly env: Environment;
  /** Directory where relative paths start. */
  readonly cwd: string;
  /** True when a person sits at standard input. */
  readonly isInputTerminal: boolean;
  /** True when standard output is shown to a person. */
  readonly isOutputTerminal: boolean;
  /** True when standard error is shown to a person. */
  readonly isErrorTerminal: boolean;
  /** Aborted when the program shall end. */
  readonly signal: AbortSignal;
  /** Opens a URL in the browser of the user. */
  readonly openBrowser: (url: string) => Promise<void>;
  /** Starts an API server in this process, for `--core` and `admin dashboard`. */
  readonly startServer?: StartServer;
}
