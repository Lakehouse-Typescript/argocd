/** Connects the terminal of the user interface with a shell in a container. */
import { on } from 'node:events';
import type { Readable } from 'node:stream';
import { WebSocket } from 'ws';
import type { ExecSession } from '../../cluster/exec.ts';
import { ArgoError } from '../../errors.ts';
import { parseJsonObject } from '../../json/index.ts';
import { Flag } from './flag.ts';

/** Whether a user may go on: `renewed` when the browser should connect again with its new token. */
export type Standing = 'valid' | 'renewed' | 'expired' | 'denied';

/** Options of {@link TerminalSession}. */
export interface TerminalSessionOptions {
  readonly socket: WebSocket;
  /** Checks the token and the rights of the user. */
  readonly check: () => Promise<Standing>;
  /** Starts a command in the container. */
  readonly start: (command: string, signal: AbortSignal) => Promise<ExecSession>;
  /** How often to check a quiet session, and to send something that keeps proxies from closing it. */
  readonly intervalMs?: number;
}

/** Tells a shell that the user has nothing more to say. */
const END_OF_TRANSMISSION = '\u0004';
const RECONNECT_MESSAGE = '\nReconnect because the token was refreshed...\n';
const RECONNECT_COMMAND = JSON.stringify({ Code: 1 });
/** How long a shell may take to end after its user has gone. */
const GRACE = 1000;

interface WindowSize {
  readonly columns: number;
  readonly rows: number;
}

type Message = { readonly input: string } | { readonly size: WindowSize };

/** Reads a message of the user interface. Throws for all others. */
function parseMessage(text: string): Message {
  const { operation, data, rows, cols } = parseJsonObject(text);
  const size = { columns: lengthOf(cols), rows: lengthOf(rows) };
  if (operation === 'resize') return { size };
  if (operation === 'stdin' && typeof data === 'string') return { input: data };
  throw invalidMessage();
}

function lengthOf(value: unknown): number {
  const length = value ?? 0;
  if (typeof length === 'number' && Number.isInteger(length) && length >= 0 && length <= 65_535)
    return length;
  throw invalidMessage();
}

const invalidMessage = (): ArgoError =>
  new ArgoError('INVALID_ARGUMENT', 'the message is not one of the user interface');

/** One connection of a user. */
export class TerminalSession {
  readonly #options: TerminalSessionOptions;
  /** Aborted when the shell did not end by itself. */
  readonly #killed = new AbortController();
  #hasEnded = false;
  #timer: NodeJS.Timeout | undefined;
  #size: WindowSize | undefined;
  #shell: ExecSession | undefined;
  /** Raised when there is another shell, or never again. */
  readonly #news = new Flag();

  constructor(options: TerminalSessionOptions) {
    this.#options = options;
    const { socket } = options;
    socket.on('error', () => undefined); // it is closed after that
    socket.once('close', () => this.end());
    if (socket.readyState !== WebSocket.OPEN) this.end();
  }

  /**
   * Lets the user work with the first of the shells. The next one follows if it ends with an error, for example because
   * the container does not have it. Throws the error of the last one.
   */
  async run(shells: readonly string[]): Promise<void> {
    const { intervalMs = 5000 } = this.#options;
    const pings = setInterval(() => void this.#keepAlive(), intervalMs);
    // Ends with the socket at the latest, so that nobody has to wait for it.
    void this.#readInput();
    try {
      let problem: unknown = new ArgoError('FAILED_PRECONDITION', 'no shells are allowed');
      for (const shell of shells) {
        if (this.#hasEnded) return;
        try {
          const code = await this.#use(shell);
          if (code === 0) return;
          problem = new ArgoError('INTERNAL', `command terminated with exit code ${code}`);
        } catch (error) {
          problem = error;
        }
      }
      if (!this.#hasEnded) throw problem;
    } finally {
      clearInterval(pings);
      this.end();
      clearTimeout(this.#timer);
    }
  }

  /** Ends the shell and the connection. */
  end(): void {
    if (this.#hasEnded) return;
    this.#hasEnded = true;
    this.#leave();
    this.#news.raise();
    this.#timer = setTimeout(() => this.#killed.abort(), GRACE);
    this.#options.socket.close(1000);
  }

  #leave(): void {
    this.#shell?.stdin.end(END_OF_TRANSMISSION);
  }

  /** Resolves with the exit code of a shell once all its output is on the way to the user. */
  async #use(command: string): Promise<number> {
    const shell = await this.#options.start(command, this.#killed.signal);
    this.#shell = shell;
    if (this.#size !== undefined) shell.resize(this.#size.columns, this.#size.rows);
    this.#news.raise();
    if (this.#hasEnded) this.#leave();
    try {
      await this.#showOutput(shell.stdout);
      return await shell.exitCode;
    } finally {
      shell.close();
      this.#shell = undefined;
    }
  }

  async #showOutput(output: Readable): Promise<void> {
    // Characters may be split between two parts.
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    for await (const part of output) await this.#show(decoder.decode(part, { stream: true }));
  }

  #show(data: string): Promise<void> {
    return this.#send(JSON.stringify({ operation: 'stdout', data, rows: 0, cols: 0 }));
  }

  /** Resolves when there is room for more, or when the connection is closed. */
  #send(text: string): Promise<void> {
    return new Promise((resolve) => this.#options.socket.send(text, () => resolve()));
  }

  /** The running shell, or the next one while there is none. */
  async #nextShell(): Promise<ExecSession | undefined> {
    while (this.#shell === undefined && !this.#hasEnded) await this.#news.wait();
    return this.#shell;
  }

  /** Passes on what the user types. Reads no faster than the shell does. */
  async #readInput(): Promise<void> {
    const { socket } = this.#options;
    try {
      if (!(await this.#mayGoOn())) return;
      const events = { close: ['close'], highWaterMark: 1, lowWaterMark: 1 };
      for await (const [data] of on(socket, 'message', events)) {
        const message = parseMessage(String(data));
        if (!(await this.#mayGoOn())) return;
        const shell = await this.#nextShell();
        if (shell === undefined) return;
        if ('size' in message) {
          this.#size = message.size;
          shell.resize(message.size.columns, message.size.rows);
        } else await new Promise<void>((resolve) => shell.stdin.write(message.input, () => resolve()));
      }
    } catch {
      // Nobody can know what a client wants that sends something else.
    } finally {
      this.end();
    }
  }

  /** Checks the user, and tells them why the session ends. */
  async #mayGoOn(isQuiet = false): Promise<boolean> {
    const standing = await this.#options.check().catch((): Standing => 'expired');
    if (standing === 'denied') await this.#show('Permission denied');
    else if (standing === 'expired' || (standing === 'renewed' && !isQuiet)) {
      await this.#show(RECONNECT_MESSAGE);
      await this.#send(RECONNECT_COMMAND);
    }
    return standing === 'valid' || standing === 'renewed';
  }

  async #keepAlive(): Promise<void> {
    // The program in the shell may go on writing without any input, so that this is not only for the proxies.
    if (!(await this.#mayGoOn(true))) this.end();
    else if (this.#options.socket.readyState === WebSocket.OPEN) this.#options.socket.ping('ping');
  }
}
