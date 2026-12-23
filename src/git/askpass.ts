/**
 * Hands credentials to `git` without putting them in its environment or arguments, where other tools could leak
 * them: the environment only names a socket and a random id, and `git` calls a helper that asks for the password.
 * The protocol is the one of the original, so plugins with Argo CD's own helper work too.
 */
import { randomUUID } from 'node:crypto';
import { chmod, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  makeGenericClientConstructor,
  Server,
  ServerCredentials,
  type ServiceDefinition,
  status,
  type UntypedServiceImplementation,
} from '@grpc/grpc-js';
import protobuf from 'protobufjs';
import { ArgoError } from '../errors.ts';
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

const root = protobuf.Root.fromJSON({
  nested: {
    askpass: {
      nested: {
        CredentialsRequest: { fields: { nonce: { type: 'string', id: 1 } } },
        CredentialsResponse: {
          fields: { username: { type: 'string', id: 1 }, password: { type: 'string', id: 2 } },
        },
      },
    },
  },
});
const RequestType = root.lookupType('askpass.CredentialsRequest');
const ResponseType = root.lookupType('askpass.CredentialsResponse');

const service: ServiceDefinition = {
  GetCredentials: {
    path: '/askpass.AskPassService/GetCredentials',
    requestStream: false,
    responseStream: false,
    requestSerialize: (value: object) => Buffer.from(RequestType.encode(value).finish()),
    requestDeserialize: (data: Buffer) => RequestType.toObject(RequestType.decode(data)),
    responseSerialize: (value: object) => Buffer.from(ResponseType.encode(value).finish()),
    responseDeserialize: (data: Buffer) => ResponseType.toObject(ResponseType.decode(data)),
  },
};

/** Client of the service, for tests and other processes. */
export const AskPassClient = makeGenericClientConstructor(service, 'askpass.AskPassService');

/** Options of {@link AskPassServer.start}. */
export interface AskPassOptions {
  /** Socket to listen on. By default a private one is created; set it to share it with plugin containers. */
  socketPath?: string;
}

/** The credential store of a server process. */
export class AskPassServer implements CredentialStore {
  readonly socketPath: string;
  readonly #credentials = new Map<string, { username: string; password: string }>();
  readonly #directory: SecretDirectory;
  readonly #server = new Server();
  readonly #helper: string;

  private constructor(directory: SecretDirectory, helper: string, socketPath: string) {
    this.#directory = directory;
    this.#helper = helper;
    this.socketPath = socketPath;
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
    const implementation: UntypedServiceImplementation = {
      GetCredentials: (
        call: { request: { nonce?: string } },
        callback: (error: { code: status; details: string } | null, value?: object) => void,
      ) => {
        const { nonce } = call.request;
        const credentials = nonce ? this.#credentials.get(nonce) : undefined;
        if (!nonce) callback({ code: status.INVALID_ARGUMENT, details: 'missing nonce' });
        else if (!credentials) callback({ code: status.NOT_FOUND, details: 'unknown nonce' });
        else callback(null, credentials);
      },
    };
    this.#server.addService(service, implementation);
    await new Promise<void>((resolve, reject) => {
      this.#server.bindAsync(`unix:${this.socketPath}`, ServerCredentials.createInsecure(), (error) => {
        if (error)
          reject(new ArgoError('INTERNAL', `cannot listen for credential requests: ${error.message}`));
        else resolve();
      });
    });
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
    this.#server.forceShutdown();
    await rm(this.socketPath, { force: true });
    await this.#directory.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
