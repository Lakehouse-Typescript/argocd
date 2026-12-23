#!/usr/bin/env node
/**
 * Runs one of the programs with the streams and signals of the process. As in the image of the original, one file is all
 * programs: the name it is started under, or `ARGOCD_BINARY_NAME`, chooses. Without a name of a server it is `argocd`.
 */
import { constants } from 'node:os';
import { basename } from 'node:path';
import type { Writable } from 'node:stream';
import { loadProgram } from '../programs/index.ts';
import type { StartServer } from './headless.ts';
import type { CliIo } from './io.ts';

/** Status of a program that a signal has ended, as shells report it. */
const SIGNAL_STATUS = 128;

/** Waits until everything written is out; `process.exit` would drop the rest of a pipe. */
const flush = (stream: Writable): Promise<void> =>
  new Promise((resolve) => {
    if (stream.destroyed || stream.writableEnded) resolve();
    else stream.write('', () => resolve());
  });

function ignoreClosedPipe(stream: Writable): void {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    // The reader, such as `head`, has seen enough.
    if (error.code === 'EPIPE') process.exit(SIGNAL_STATUS + constants.signals.SIGPIPE);
    throw error;
  });
}

const NAMES = { SIGINT: 'interrupt', SIGTERM: 'terminated' } as const;

/** Aborts with the first signal. The second one ends the process at once. */
function signalFromProcess(): AbortSignal {
  const controller = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const)
    process.once(name, () => {
      controller.abort(new Error(`signal ${NAMES[name]}`));
      process.once(name, () => process.exit(SIGNAL_STATUS + constants.signals[name]));
    });
  return controller.signal;
}

async function openBrowser(url: string): Promise<void> {
  const { startBrowser } = await import('./browser.ts');
  await startBrowser(url);
}

const startServer: StartServer = async (options) => {
  const { startLocalServer } = await import('../programs/local-server.ts');
  return startLocalServer(options);
};

async function main(): Promise<void> {
  ignoreClosedPipe(process.stdout);
  ignoreClosedPipe(process.stderr);
  const io: CliIo = {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
    isInputTerminal: process.stdin.isTTY === true,
    isOutputTerminal: process.stdout.isTTY === true,
    isErrorTerminal: process.stderr.isTTY === true,
    signal: signalFromProcess(),
    openBrowser,
    startServer,
  };
  const [, file = '', ...args] = process.argv;
  const run = await loadProgram(process.env['ARGOCD_BINARY_NAME'] || basename(file));
  const status = await run(args, io);
  await Promise.all([flush(process.stdout), flush(process.stderr)]);
  process.exit(status);
}

await main();
