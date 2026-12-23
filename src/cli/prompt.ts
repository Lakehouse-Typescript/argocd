/** Questions to the person at the terminal. */
import { ReadStream } from 'node:tty';
import { ArgoError } from '../errors.ts';
import type { CliIo } from './io.ts';

const canceled = (): ArgoError => new ArgoError('ABORTED', 'context canceled');

/** Longest answer that is read. */
const MAX_ANSWER = 1024 * 1024;

/** Reads answers from standard input. What comes after an answer is kept for the next question. */
export class Prompter {
  readonly #io: CliIo;
  #rest = '';
  #isEnded = false;

  constructor(io: CliIo) {
    this.#io = io;
  }

  /** Asks and reads one line. Throws `EOF` when the input has ended. */
  async line(question: string): Promise<string> {
    this.#io.stdout.write(question);
    return this.#read('\n');
  }

  /** Asks until there is an answer that is not empty. */
  async text(label: string): Promise<string> {
    for (;;) {
      const answer = (await this.line(`${label}: `)).trim();
      if (answer !== '') return answer;
    }
  }

  /** Asks for a password. A terminal does not show it. */
  async password(label = 'Password'): Promise<string> {
    if (!this.#io.isInputTerminal) return (await this.line(`${label}: `)).trim();
    for (;;) {
      const answer = await this.hidden(`${label}: `);
      if (answer !== '') return answer;
    }
  }

  /** Reads one line that the terminal does not show. */
  async hidden(question: string): Promise<string> {
    const terminal = this.#io.stdin;
    this.#io.stdout.write(question);
    if (!(terminal instanceof ReadStream))
      throw new ArgoError('FAILED_PRECONDITION', 'inappropriate ioctl for device');
    terminal.setRawMode(true);
    try {
      const typed = await this.#read('\r');
      if (typed.includes('\x03')) throw new ArgoError('ABORTED', 'interrupted');
      return withoutErased(typed);
    } finally {
      terminal.setRawMode(false);
      this.#io.stdout.write('\n');
    }
  }

  /** Asks a question with a fixed set of answers until one of them is given; its first letter is returned. */
  async choice(question: string, ...answers: string[]): Promise<string> {
    for (;;) {
      const answer = (await this.line(question)).trim().toLowerCase();
      if (answers.some((other) => answer === other || answer === other[0])) return answer[0] ?? '';
    }
  }

  /** Asks a yes-or-no question. */
  async confirm(question: string): Promise<boolean> {
    return (await this.choice(question, 'yes', 'no')) === 'y';
  }

  /** The text up to `end`; a raw terminal also ends a line with Ctrl+C, Ctrl+D or a line feed. */
  async #read(end: '\n' | '\r'): Promise<string> {
    const { stdin, signal } = this.#io;
    const ends = end === '\n' ? /\n/ : /[\r\n\x03\x04]/;
    for (;;) {
      if (signal.aborted) throw canceled();
      const at = this.#rest.search(ends);
      if (at >= 0) {
        const line = this.#rest.slice(0, this.#rest[at] === '\x03' ? at + 1 : at);
        this.#rest = this.#rest.slice(at + 1);
        return line;
      }
      if (this.#isEnded || this.#rest.length > MAX_ANSWER) throw new ArgoError('INVALID_ARGUMENT', 'EOF');
      const chunk = await nextChunk(stdin, signal);
      if (chunk === undefined) this.#isEnded = true;
      else this.#rest += chunk;
    }
  }
}

/** Removes what was typed before a backspace. */
function withoutErased(typed: string): string {
  const kept: string[] = [];
  for (const char of typed)
    if (char === '\x7f' || char === '\b') kept.pop();
    else kept.push(char);
  return kept.join('');
}

/** Waits for input; `undefined` at its end. The stream stops reading afterwards. */
function nextChunk(stdin: CliIo['stdin'], signal: AbortSignal): Promise<string | undefined> {
  if (stdin.readableEnded || stdin.destroyed) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void): void => {
      stdin.off('data', onData).off('end', onEnd).off('error', onError);
      signal.removeEventListener('abort', onAbort);
      stdin.pause();
      settle();
    };
    const onData = (chunk: Buffer | string): void => finish(() => resolve(String(chunk)));
    const onEnd = (): void => finish(() => resolve(undefined));
    const onError = (error: Error): void => finish(() => reject(error));
    const onAbort = (): void => finish(() => reject(canceled()));
    stdin.once('data', onData).once('end', onEnd).once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    stdin.resume();
  });
}
