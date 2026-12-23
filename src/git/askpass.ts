/**
 * Hands credentials to `git` without putting them in its environment or arguments, where other tools could leak
 * them: the environment only names a socket and a random id, and `git` calls a helper that asks for the password.
 * The protocol is the one of the original, so plugins with Argo CD's own helper work too.
 */
import { randomUUID } from 'node:crypto';
import { chmod, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { getString } from '../json/index.ts';
import { Dispatcher, type Method } from '../rpc/dispatch.ts';
import { RpcServer } from '../rpc/server.ts';
import { RpcError, Status } from '../rpc/status.ts';
import { DELIMITED, readFields, WireWriter } from '../rpc/wire.ts';
import { SecretDirectory, shellQuote } from './temp.ts';

/** Stores credentials for as long as a command needs them. */
export interface CredentialStore {
  /** Stores a user name and password and returns their id. */
  add(username: string, password: string): string;
  /** Forgets the credentials. */
  remove(id: string): void;
  /** The variables that make `git` use the credentials with this id. */
  environment(id: string): Record<string, string>;
}

type Credentials = Readonly<{ username: string; password: string }>;

/** The only method of the service: exchanges an id for credentials. */
const getCredentials = (credentials: ReadonlyMap<string, Credentials>): Method => ({
  path: '/askpass.AskPassService/GetCredentials',
  isClientStream: false,
  isServerStream: false,
  decode(bytes) {
    let nonce = '';
    readFields(bytes, 'CredentialsRequest', (number, reader) => {
      const isNonce = number === 1 && reader.wireType === DELIMITED;
      if (isNonce) nonce = reader.text();
      return isNonce;
    });
    return { nonce };
  },
  encode(message) {
    const writer = new WireWriter();
    const password = getString(message, 'password');
    const username = getString(message, 'username');
    if (password) writer.textField(2, password);
    if (username) writer.textField(1, username);
    return writer.finish();
  },
  handle(_request, { request }) {
    const nonce = getString(request ?? {}, 'nonce');
    if (!nonce) throw new RpcError(Status.InvalidArgument, 'missing nonce');
    const found = credentials.get(nonce);
    if (!found) throw new RpcError(Status.NotFound, 'unknown nonce');
    return found;
  },
});

/** Options of {@link AskPassServer.start}. */
export interface AskPassOptions {
  /** Socket to listen on. By default a private one is created; set it to share it with plugin containers. */
  socketPath?: string;
}

/** The credential store of a server process. */
export class AskPassServer implements CredentialStore {
  readonly socketPath: string;
  readonly #credentials = new Map<string, Credentials>();
  readonly #directory: SecretDirectory;
  readonly #server: RpcServer;
  readonly #helper: string;

  private constructor(directory: SecretDirectory, helper: string, socketPath: string) {
    this.#directory = directory;
    this.#helper = helper;
    this.socketPath = socketPath;
    const dispatcher = new Dispatcher({ services: {}, methods: [getCredentials(this.#credentials)] });
    this.#server = new RpcServer({ dispatcher });
  }

  /** Starts to listen on the socket. */
  static async start(options: AskPassOptions = {}): Promise<AskPassServer> {
    const directory = await SecretDirectory.create();
    // Sources run as `.ts` and the published package as `.js`; the helper is next to this file in both.
    const client = join(import.meta.dirname, `askpass-client${extname(import.meta.filename)}`);
    const script = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(client)} "$@"\n`;
    const helper = await directory.write('askpass', script, 0o700);
    const server = new AskPassServer(
      directory,
      helper,
      options.socketPath ?? join(directory.path, 'askpass.sock'),
    );
    try {
      await server.#listen();
    } catch (error) {
      await directory.close();
      throw error;
    }
    return server;
  }

  async #listen(): Promise<void> {
    await rm(this.socketPath, { force: true });
    await this.#server.listen({ path: this.socketPath });
    await chmod(this.socketPath, 0o700);
  }

  add(username: string, password: string): string {
    const id = randomUUID();
    this.#credentials.set(id, { username, password });
    return id;
  }

  remove(id: string): void {
    this.#credentials.delete(id);
  }

  environment(id: string): Record<string, string> {
    return {
      GIT_ASKPASS: this.#helper,
      ARGOCD_GIT_ASKPASS_NONCE: id,
      GIT_TERMINAL_PROMPT: '0',
      ARGOCD_BINARY_NAME: 'argocd-git-ask-pass',
      ARGOCD_ASK_PASS_SOCK: this.socketPath,
    };
  }

  /** Stops the server and forgets all credentials. */
  async close(): Promise<void> {
    this.#credentials.clear();
    await this.#server.close(0);
    await rm(this.socketPath, { force: true });
    await this.#directory.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
