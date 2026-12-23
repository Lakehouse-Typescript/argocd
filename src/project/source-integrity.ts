/** Which signatures a project asks for. */
import type { AppProject, SourceIntegrity, SourceIntegrityCheckResult } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';

/** Name of the check of GnuPG signatures of Git commits and tags. */
const GIT_GPG_CHECK = 'GIT/GPG';

/**
 * The source integrity settings of a project. The deprecated `signatureKeys` become a policy for all repositories,
 * unless there are Git policies already.
 */
export function effectiveSourceIntegrity(
  project: AppProject,
  logger: Logger = silentLogger,
): SourceIntegrity | undefined {
  const { signatureKeys = [], sourceIntegrity } = project.spec;
  const name = project.metadata.name ?? '';
  if (signatureKeys.length === 0) return sourceIntegrity;
  if (sourceIntegrity?.git) {
    logger.error(
      `Both SourceIntegrity and SignatureKeys specified in ${name} AppProject. Ignoring SignatureKeys. Migrate them to SourceIntegrity.`,
    );
    return sourceIntegrity;
  }
  logger.warn(
    sourceIntegrity
      ? `Merging SourceIntegrity with legacy SignatureKeys specified in ${name} AppProject. Migrate them to SourceIntegrity.`
      : `Creating project SourceIntegrity from legacy SignatureKeys specified in ${name} AppProject. Migrate them to SourceIntegrity.`,
  );
  const keys = signatureKeys.map(({ keyID }) => keyID);
  return { ...sourceIntegrity, git: { policies: [{ repos: [{ url: '*' }], gpg: { mode: 'head', keys } }] } };
}

/** The names of the checks that a project configures. */
export const configuredIntegrityChecks = (integrity: SourceIntegrity | undefined): string[] =>
  integrity?.git?.policies?.some((policy) => policy?.gpg) ? [GIT_GPG_CHECK] : [];

/** All problems of a check as one error; `undefined` when there are none. */
export function integrityError(result: SourceIntegrityCheckResult | undefined): ArgoError | undefined {
  const problems = (result?.Checks ?? []).flatMap(({ Name, Problems }) =>
    (Problems ?? []).map((problem) => `${Name}: ${problem}`),
  );
  return problems.length === 0 ? undefined : new ArgoError('FAILED_PRECONDITION', problems.join('\n'));
}
