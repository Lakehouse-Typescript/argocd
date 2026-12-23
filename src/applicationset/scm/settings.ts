/** How the controller may talk to SCM providers. */
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { errorMessage } from '../../errors.ts';
import type { Environment } from '../../git/env.ts';
import type { ProxySettings } from '../../git/proxy.ts';
import type { TokenSource } from '../../git/tokens.ts';
import type { Logger } from '../../log.ts';
import type { GitHubMetrics } from '../metrics/github.ts';
import type { ScmConnection } from './http.ts';

/** Settings for all SCM provider and pull request generators. */
export interface ScmSettings {
  /** Without this the generators fail. */
  readonly isEnabled: boolean;
  /** API URLs that ApplicationSets may use besides the public services; all of them when the list is empty. */
  readonly allowedProviders: readonly string[];
  /** Path of a file with certificate authorities; `''` for none. */
  readonly rootCaPath: string;
  /** Only use secrets for tokens that have the label `argocd.argoproj.io/secret-type: scm-creds`. */
  readonly isStrict: boolean;
  readonly proxy: ProxySettings;
  /** Exchanges the key of a GitHub App for tokens. */
  readonly tokens: Pick<TokenSource, 'gitHubApp'>;
  /** Counts requests to GitHub. */
  readonly gitHubMetrics?: GitHubMetrics | undefined;
  /** `GITHUB_TOKEN` and similar variables are used when an ApplicationSet has no token. */
  readonly env: Environment;
}

/**
 * The connection to a server with a certificate of its own. A file of authorities that cannot be used is logged and
 * ignored, as in the original.
 */
export async function connectionWith(
  settings: Pick<ScmSettings, 'rootCaPath' | 'proxy'>,
  isInsecure: boolean | undefined,
  certificates: string | undefined,
  logger: Logger,
): Promise<ScmConnection> {
  const ca = `${certificates ?? ''}${await readAuthorities(settings.rootCaPath, logger)}`;
  if (ca !== '' && !hasCertificate(ca))
    logger.error('failed to append certificates from PEM: proceeding without custom rootCA');
  return {
    proxy: settings.proxy,
    tls: { insecure: isInsecure === true, ...(hasCertificate(ca) && { ca }) },
  };
}

async function readAuthorities(path: string, logger: Logger): Promise<string> {
  if (path === '') return '';
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    logger.error(
      `error reading certificate from file '${path}', proceeding without custom rootCA : ${errorMessage(error)}`,
    );
    return '';
  }
}

/** True when at least one certificate can be read. */
function hasCertificate(pem: string): boolean {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/g) ?? [];
  return blocks.some((block) => {
    try {
      return new X509Certificate(block).raw.length > 0;
    } catch {
      return false;
    }
  });
}
