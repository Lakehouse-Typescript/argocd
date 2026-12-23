/** `version.VersionService`: versions of the server and of the tools that it uses. */
import { errorMessage } from '../errors.ts';
import { silentLogger } from '../log.ts';
import { helmVersionText } from '../repo/helm-command.ts';
import { kustomizeVersionText } from '../repo/kustomize.ts';
import type { messages, ServerCall, ServerExtra, VersionService } from '../rpc/index.ts';
import { PLATFORM, SERVER_VERSION } from '../version.ts';
import { isLoggedIn } from './authentication.ts';

/** The version of go-jsonnet that `src/jsonnet` follows. */
const JSONNET_VERSION = 'v0.22.0';

/** Implements the service. */
export class VersionServer implements VersionService<ServerExtra> {
  readonly #isAuthDisabled: boolean;
  #tools: Promise<Pick<messages.VersionMessage, 'HelmVersion' | 'KustomizeVersion'>> | undefined;

  constructor({ disableAuth = false }: { disableAuth?: boolean } = {}) {
    this.#isAuthDisabled = disableAuth;
  }

  async version(call: ServerCall): Promise<messages.VersionMessage> {
    // Others get to know nothing that would help to find weak points.
    if (!isLoggedIn(call) && !this.#isAuthDisabled) return { Version: SERVER_VERSION };
    this.#tools ??= this.#readTools();
    return {
      Version: SERVER_VERSION,
      BuildDate: '1970-01-01T00:00:00Z',
      GoVersion: `node${process.versions.node}`,
      Compiler: 'v8',
      Platform: PLATFORM,
      JsonnetVersion: JSONNET_VERSION,
      ...(await this.#tools),
    };
  }

  async #readTools(): Promise<Pick<messages.VersionMessage, 'HelmVersion' | 'KustomizeVersion'>> {
    // A tool that is missing is part of the answer, so it is no error for the log.
    const [HelmVersion, KustomizeVersion] = await Promise.all([
      helmVersionText(silentLogger).catch(errorMessage),
      kustomizeVersionText(undefined, silentLogger).catch(errorMessage),
    ]);
    return { HelmVersion, KustomizeVersion };
  }
}
