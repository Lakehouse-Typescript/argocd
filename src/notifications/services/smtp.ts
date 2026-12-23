/** Sends mails to an SMTP server like Go's `net/smtp` and the library gomail. */
import { createHmac } from 'node:crypto';
import type { ConnectionOptions } from 'node:tls';
import { ArgoError, wrapError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { systemCertificates } from '../../system-certificates.ts';
import { ConnectionClosedError, LineConnection } from './connection.ts';

/** An SMTP server and how to log in. */
export interface SmtpServer {
  host: string;
  port: number;
  /** Accept any certificate. */
  insecure: boolean;
  /** Without a password there is no login. */
  username: string;
  password: string;
}

/** Whom a message goes to. The addresses have no names. */
export interface Envelope {
  from: string;
  to: readonly string[];
}

const DIAL_TIMEOUT_MS = 10_000;

/** Answer of the server that is not the expected one. */
class SmtpError extends ArgoError {
  constructor(code: number, message: string) {
    super('UNAVAILABLE', `${code} ${quote(message)}`);
  }
}

/** Logs in, sends one message and logs out. */
export async function sendMail(
  server: SmtpServer,
  { from, to }: Envelope,
  message: string,
  signal: AbortSignal,
): Promise<void> {
  let session = await SmtpSession.open(server, signal);
  try {
    try {
      await session.mail(from);
    } catch (error) {
      if (!(error instanceof ConnectionClosedError)) throw error;
      // Probably a timeout of the server: the original starts again, too.
      session[Symbol.dispose]();
      session = await SmtpSession.open(server, signal);
      await session.mail(from);
    }
    for (const address of to) await session.recipient(address);
    await session.data(message);
  } catch (error) {
    if (signal.aborted) throw error;
    throw wrapError('gomail: could not send email 1', error);
  } finally {
    await session.quit();
    session[Symbol.dispose]();
  }
}

class SmtpSession implements Disposable {
  readonly #server: SmtpServer;
  readonly #connection: LineConnection;
  #isSecure = false;
  /** What the server offers. Missing when it knows only the old greeting. */
  #extensions: Map<string, string> | undefined;
  /** Why the server refused the greeting. */
  #greetingError: unknown;

  private constructor(server: SmtpServer, connection: LineConnection) {
    this.#server = server;
    this.#connection = connection;
  }

  static async open(server: SmtpServer, signal: AbortSignal): Promise<SmtpSession> {
    const { host, port } = server;
    const connection = await LineConnection.open({ host, port }, DIAL_TIMEOUT_MS, signal);
    const session = new SmtpSession(server, connection);
    try {
      await session.#start();
      return session;
    } catch (error) {
      session[Symbol.dispose]();
      throw error;
    }
  }

  async #start(): Promise<void> {
    const { port, username, password } = this.#server;
    const hasLogin = username !== '' && password !== '';
    if (hasLogin && port === 465) await this.#secure();
    await this.#answer(220);
    try {
      await this.#greet();
    } catch {
      await this.#command('HELO localhost', 250).catch((error: unknown) => {
        this.#greetingError = error;
      });
    }
    if (!this.#isSecure && this.#extensions?.has('STARTTLS')) {
      await this.#command('STARTTLS', 220);
      await this.#secure();
      await this.#greet();
    }
    const mechanisms = this.#extensions?.get('AUTH');
    if (hasLogin && mechanisms !== undefined) await this.#logIn(mechanisms);
  }

  async mail(from: string): Promise<void> {
    checkLine(from);
    if (this.#greetingError) throw this.#greetingError;
    const options = ['8BITMIME', 'SMTPUTF8'].filter((name) => this.#extensions?.has(name));
    const parameters = options.map((name) => (name === '8BITMIME' ? ' BODY=8BITMIME' : ` ${name}`));
    await this.#command(`MAIL FROM:<${from}>${parameters.join('')}`, 250);
  }

  async recipient(address: string): Promise<void> {
    checkLine(address);
    await this.#command(`RCPT TO:<${address}>`, 25);
  }

  async data(message: string): Promise<void> {
    await this.#command('DATA', 354);
    const text = message.replaceAll('\r\n.', '\r\n..');
    this.#connection.write(`${text}${text.endsWith('\r\n') ? '' : '\r\n'}.\r\n`);
    await this.#answer(250);
  }

  /** The message is sent or refused already, so that an error does not matter. */
  async quit(): Promise<void> {
    await this.#command('QUIT', 221).catch(() => undefined);
  }

  [Symbol.dispose](): void {
    this.#connection[Symbol.dispose]();
  }

  async #secure(): Promise<void> {
    const { host, insecure } = this.#server;
    const options: ConnectionOptions = insecure
      ? { rejectUnauthorized: false }
      : { ca: systemCertificates() };
    await this.#connection.secure(host, options);
    this.#isSecure = true;
  }

  async #greet(): Promise<void> {
    const [, ...lines] = (await this.#command('EHLO localhost', 250)).message.split('\n');
    this.#extensions = new Map(
      lines.map((line) => {
        const [name = '', ...parameters] = line.split(' ');
        return [name, parameters.join(' ')];
      }),
    );
  }

  async #logIn(mechanisms: string): Promise<void> {
    try {
      const { command, answer } = this.#login(mechanisms);
      let reply = await this.#command(command);
      while (reply.code === 334) {
        const challenge = Buffer.from(reply.message, 'base64');
        const text = await this.#orCancel(() => answer(challenge));
        reply = await this.#command(Buffer.from(text).toString('base64'));
      }
      if (reply.code !== 235)
        await this.#orCancel(() => Promise.reject(new SmtpError(reply.code, reply.message)));
    } catch (error) {
      await this.quit();
      throw error;
    }
  }

  /** Tells the server that the login has ended when `run` fails. */
  async #orCancel<T>(run: () => T | Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      await this.#command('*').catch(() => undefined);
      throw error;
    }
  }

  /** The command that starts the login, and what to answer to the server. */
  #login(mechanisms: string): { command: string; answer: (challenge: Buffer) => string } {
    const { host, username, password } = this.#server;
    if (mechanisms.includes('CRAM-MD5')) {
      const digest = (challenge: Buffer): string =>
        createHmac('md5', password).update(challenge).digest('hex');
      return { command: 'AUTH CRAM-MD5', answer: (challenge) => `${username} ${digest(challenge)}` };
    }
    if (mechanisms.includes('LOGIN') && !mechanisms.includes('PLAIN')) {
      return {
        command: 'AUTH LOGIN',
        answer: (challenge) => {
          const question = challenge.toString('utf8');
          if (question === 'Username:') return username;
          if (question === 'Password:') return password;
          throw new ArgoError('UNAUTHENTICATED', `gomail: unexpected server challenge: ${question}`);
        },
      };
    }
    if (!this.#isSecure && !['localhost', '127.0.0.1', '::1'].includes(host)) {
      throw new ArgoError('UNAUTHENTICATED', 'unencrypted connection');
    }
    const credentials = Buffer.from(`\0${username}\0${password}`).toString('base64');
    return {
      command: `AUTH PLAIN ${credentials}`,
      answer: () => {
        throw new ArgoError('UNAUTHENTICATED', 'unexpected server challenge');
      },
    };
  }

  #command(line: string, expected = 0): Promise<{ code: number; message: string }> {
    this.#connection.write(`${line}\r\n`);
    return this.#answer(expected);
  }

  /** Reads an answer. `expected` is a code, the start of one, or 0 for any. */
  async #answer(expected: number): Promise<{ code: number; message: string }> {
    let isLast = false;
    let code = 0;
    const lines: string[] = [];
    while (!isLast) {
      const line = await this.#connection.readLine();
      const [, digits, mark, text = ''] = /^(\d{3})([ -])(.*)$/.exec(line) ?? [];
      if (lines.length === 0) {
        if (digits === undefined || Number(digits) < 100) throw invalidAnswer(line);
        code = Number(digits);
      }
      const continues = Number(digits) === code;
      lines.push(continues ? text : line);
      isLast = continues && mark === ' ';
      if (lines.length > MAX_ANSWER_LINES)
        throw new ArgoError('FAILED_PRECONDITION', 'the answer is too long');
    }
    const message = lines.join('\n');
    if (!String(code).startsWith(String(expected || ''))) throw new SmtpError(code, message);
    return { code, message };
  }
}

const MAX_ANSWER_LINES = 1000;

const invalidAnswer = (line: string): ArgoError => {
  const problem = /^.{3}[ -]/.test(line) ? 'invalid response code' : 'short response';
  return new ArgoError('UNAVAILABLE', `${problem}: ${quote(line)}`);
};

/** An address with line breaks could smuggle in commands. */
function checkLine(text: string): void {
  if (/[\r\n]/.test(text)) {
    throw new ArgoError('INVALID_ARGUMENT', 'smtp: A line must not contain CR or LF');
  }
}
