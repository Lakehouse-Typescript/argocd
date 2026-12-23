/** The commit server: an own process or a part of another one that may push to the repositories with manifests. */
import { ArgoError } from '../errors.ts';
import { AskPassServer } from '../git/askpass.ts';
import { type TrustPaths, trustPathsFromEnv } from '../git/certs.ts';
import { credentialContext } from '../git/creds.ts';
import type { Environment } from '../git/env.ts';
import { gpgHomeFromEnv } from '../git/gpg.ts';
import type { TokenSource } from '../git/tokens.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { CommitMetrics } from './metrics.ts';
import { GitCommitService } from './service.ts';
import { importSigningKey, type SigningKeyOptions } from './signing.ts';
import type {
  CallOptions,
  CommitHydratedManifestsRequest,
  CommitHydratedManifestsResponse,
  CommitService,
} from './types.ts';

/** Options of {@link CommitServer.start}. */
export interface CommitServerOptions {
  /** Signs the commits with GnuPG; they are not signed by default. */
  signingKey?: SigningKeyOptions;
  /** Custom certificates and SSH known hosts. */
  trust?: TrustPaths;
  /** Fetches access tokens of GitHub, Google and Azure. */
  tokens?: TokenSource;
  metrics?: CommitMetrics;
  /** Variables with further settings for Git; the ones of this process by default. */
  env?: Environment;
  logger?: Logger;
}

/** Reads the settings that the original takes from environment variables. */
export function commitServerOptionsFromEnv(env: Environment = process.env): CommitServerOptions {
  const keyFile = env['ARGOCD_COMMIT_SERVER_SIGNING_KEY_PATH'];
  const passphraseFile = env['ARGOCD_COMMIT_SERVER_SIGNING_KEY_PASSPHRASE_FILE'];
  if (!keyFile && passphraseFile) {
    throw new ArgoError(
      'CONFIG_INVALID',
      'signing-key-passphrase-file is set but signing-key-path is empty; set signing-key-path to enable signing',
    );
  }
  const signingKey = {
    keyFile: keyFile ?? '',
    gpgHome: gpgHomeFromEnv(env),
    ...(passphraseFile ? { passphraseFile } : {}),
  };
  return { ...(keyFile ? { signingKey } : {}), trust: trustPathsFromEnv(env), env };
}

/** Commits hydrated manifests, and holds what that needs: the store for credentials and the key for signatures. */
export class CommitServer implements CommitService {
  readonly #service: CommitService;
  readonly #cleanUps: readonly (() => Promise<void>)[];
  readonly #closing = new AbortController();
  readonly #running = new Set<Promise<unknown>>();
  #closed: Promise<void> | undefined;

  private constructor(service: CommitService, cleanUps: readonly (() => Promise<void>)[]) {
    this.#service = service;
    this.#cleanUps = cleanUps;
  }

  /** Starts a commit server. Fails when the signing key cannot be used. */
  static async start(options: CommitServerOptions = {}): Promise<CommitServer> {
    const { signingKey, trust, tokens, metrics, env = process.env, logger = silentLogger } = options;
    const askPass = await AskPassServer.start();
    try {
      const signing = signingKey && (await importSigningKey(signingKey, env, logger));
      if (signing) {
        const { id: keyID, fingerprint } = signing.key;
        logger.info('Hydrated commit signing enabled', {
          keyID,
          fingerprint,
          gnupgHome: signing.keyring.home,
        });
      }
      const service = new GitCommitService({
        credentials: credentialContext({
          store: askPass,
          logger,
          ...(trust ? { trust } : {}),
          ...(tokens ? { tokens } : {}),
        }),
        signing: signing && { key: signing.key, gpgHome: signing.keyring.home },
        ...(metrics ? { metrics } : {}),
        env,
        logger,
      });
      return new CommitServer(service, [() => askPass.close(), async () => signing?.keyring.close()]);
    } catch (error) {
      await askPass.close();
      throw error;
    }
  }

  async commitHydratedManifests(
    request: CommitHydratedManifestsRequest,
    options: CallOptions = {},
  ): Promise<CommitHydratedManifestsResponse> {
    const closing = this.#closing.signal;
    if (closing.aborted) throw new ArgoError('UNAVAILABLE', 'the commit server is closed');
    const signal = options.signal ? AbortSignal.any([closing, options.signal]) : closing;
    const operation = this.#service.commitHydratedManifests(request, { signal });
    this.#running.add(operation);
    try {
      return await operation;
    } finally {
      this.#running.delete(operation);
    }
  }

  /** Aborts all requests except for those that are pushing already, which are finished first. */
  close(): Promise<void> {
    this.#closed ??= this.#close();
    return this.#closed;
  }

  async #close(): Promise<void> {
    this.#closing.abort(new ArgoError('ABORTED', 'the commit server was closed'));
    await Promise.allSettled(this.#running);
    await Promise.all(this.#cleanUps.map((cleanUp) => cleanUp()));
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
