/** An SMTP server that says what a test tells it to. It answers like the one in the oracle. */
import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';

export interface SmtpServerOptions {
  /** What the server offers after `EHLO`. */
  extensions?: readonly string[];
  /** Replies by the command they answer. */
  replies?: Readonly<Record<string, string>>;
  /** Certificate and key (PEM), for `STARTTLS` and `isSecure`. */
  tls?: { cert: string; key: string };
  /** Starts with TLS. */
  isSecure?: boolean;
}

export class SmtpServer {
  /** Everything that the clients sent, in one text for each connection. */
  readonly transcripts: string[] = [];
  readonly #options: SmtpServerOptions;
  readonly #server: Server;

  constructor(options: SmtpServerOptions = {}) {
    this.#options = options;
    this.#server = createServer((socket) => {
      const index = this.transcripts.push('') - 1;
      const log = (text: string): void => {
        this.transcripts[index] += text;
      };
      const start = options.isSecure ? this.#secure(socket) : socket;
      void this.#serve(start, log, 'mail.example.com ESMTP').catch(() => socket.destroy());
    });
  }

  async start(): Promise<number> {
    this.#server.listen(0);
    await once(this.#server, 'listening');
    const address = this.#server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    return address.port;
  }

  async close(): Promise<void> {
    this.#server.close();
    await once(this.#server, 'close');
  }

  #secure(socket: Socket): TLSSocket {
    const secureContext = createSecureContext(this.#options.tls);
    return new TLSSocket(socket, { isServer: true, secureContext });
  }

  async #serve(socket: Socket, log: (text: string) => void, greeting?: string): Promise<void> {
    socket.on('error', () => undefined);
    const { extensions = [], replies = {}, tls } = this.#options;
    if (greeting !== undefined) socket.write(`220 ${greeting}\r\n`);
    let buffered = '';
    let isData = false;
    for await (const chunk of socket.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      buffered += chunk.toString('utf8');
      while (buffered.includes('\n')) {
        const line = buffered.slice(0, buffered.indexOf('\n') + 1);
        buffered = buffered.slice(line.length);
        log(line);
        if (isData) {
          if (line === '.\r\n') {
            isData = false;
            socket.write('250 queued\r\n');
          }
          continue;
        }
        const verb = (line.trim().split(/\s+/)[0] ?? '').toUpperCase();
        const reply = replies[verb] ?? defaultReply(verb, line, extensions);
        isData = verb === 'DATA' && reply.startsWith('354');
        socket.write(`${reply}\r\n`);
        if (verb === 'QUIT') {
          socket.end();
          return;
        }
        if (verb === 'STARTTLS' && reply.startsWith('220') && tls) {
          log('(TLS)\n');
          await this.#serve(this.#secure(socket), log);
          return;
        }
      }
    }
  }
}

function defaultReply(verb: string, line: string, extensions: readonly string[]): string {
  switch (verb) {
    case 'EHLO': {
      const lines = ['mail.example.com', ...extensions];
      return lines.map((text, i) => `250${i === lines.length - 1 ? ' ' : '-'}${text}`).join('\r\n');
    }
    case 'DATA':
      return '354 go ahead';
    case 'QUIT':
      return '221 bye';
    case 'STARTTLS':
      return '220 go ahead';
    case 'AUTH':
      if (line.startsWith('AUTH LOGIN')) return '334 VXNlcm5hbWU6';
      if (line.startsWith('AUTH CRAM-MD5'))
        return '334 PDE4OTYuNjk3MTcwOTUyQHBvc3RvZmZpY2UucmVzdG9uLm1jaS5uZXQ+';
      return '235 ok';
    case 'DXNLCG==':
      return '334 UGFzc3dvcmQ6';
    default:
      return line.trim().includes(' ') || verb === 'RSET' ? '250 ok' : '235 ok';
  }
}
