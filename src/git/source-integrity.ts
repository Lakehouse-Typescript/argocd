/** Checks that the commits and tags of a source are signed as the project of the application demands. */
import type {
  ApplicationSource,
  SourceIntegrity,
  SourceIntegrityCheckResult,
  SourceIntegrityGitPolicy,
  SourceIntegrityGitPolicyGPG,
} from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { matchGlob } from '../glob/index.ts';
import { type Logger, silentLogger } from '../log.ts';
import { type GpgKeyring, isFingerprint, isGpgEnabled, isKeyId, isTrustLevel, toKeyId } from './gpg.ts';
import { isCommitSha } from './revision.ts';
import type { SignatureStatus, SignedRevision } from './signatures.ts';

/** Reporting more would flood the user interface and the logs. */
const MAX_PROBLEMS = 10;
const MAX_VERIFICATION_LINES = 40;

/** The parts of a Git client that a check needs. */
export interface SignatureReader {
  readonly repoUrl: string;
  /** The signatures of a revision, and with `deep` of its history. */
  listSignatures(
    revision: string,
    deep: boolean,
    signal?: AbortSignal,
  ): Promise<{ signatures: SignedRevision[]; legacyOutput: string }>;
}

/** What {@link verifyGitSource} found out. */
export interface IntegrityReport {
  result: SourceIntegrityCheckResult;
  /** One sentence for clients that do not know the detailed result. */
  description: string;
}

/** What the checks need from the process. */
export interface IntegrityContext {
  keyring: GpgKeyring;
  logger?: Logger;
}

type GpgPolicy = SourceIntegrityGitPolicyGPG;

/** True when one of the sources must meet a signature policy. */
export function hasIntegrityCriteria(
  integrity: SourceIntegrity | undefined,
  sources: readonly ApplicationSource[],
): boolean {
  return sources.some((source) => {
    const isGit = source.repoURL !== '' && !source.repoURL.startsWith('oci://') && !source.chart;
    if (!isGit) return false;
    const [policy, ...others] = matchingPolicies(integrity, source.repoURL);
    // Several matching policies are a mistake that the check itself reports.
    return others.length > 0 || (policy !== undefined && activeGpgPolicy(policy) !== undefined);
  });
}

/** Checks a revision that is checked out. Returns `undefined` when no policy applies to the repository. */
export async function verifyGitSource(
  integrity: SourceIntegrity | undefined,
  client: SignatureReader,
  revision: string,
  context: IntegrityContext,
  signal?: AbortSignal,
): Promise<IntegrityReport | undefined> {
  const policies = matchingPolicies(integrity, client.repoUrl);
  if (policies.length > 1) {
    // Fail instead of choosing one: a mistake in the settings must not turn off a check.
    throw new ArgoError(
      'CONFIG_INVALID',
      `multiple (${policies.length}) git source integrity policies found for repo URL: ${client.repoUrl}`,
    );
  }
  const policy = policies[0] && activeGpgPolicy(policies[0]);
  if (!policy) {
    if (policies[0]?.gpg && !isGpgEnabled()) {
      context.logger?.warn(
        'SourceIntegrity criteria for git+gpg declared, but it is turned off by ARGOCD_GPG_ENABLED',
      );
    }
    return undefined;
  }
  if (policy.mode !== 'head' && policy.mode !== 'strict') {
    throw new ArgoError(
      'CONFIG_INVALID',
      `unknown GPG mode "${policy.mode}" configured for GIT source integrity`,
    );
  }
  const { signatures, legacyOutput } = await client.listSignatures(
    revision,
    policy.mode === 'strict',
    signal,
  );
  const newest = signatures[0];
  if (!newest) {
    throw new ArgoError('INTERNAL', `git LsSignatures found no signatures for ${revision}`);
  }
  const keys = policy.keys ?? [];
  const problems = await describeProblems(keys, signatures, context);
  const description = await describeLegacyProblem(revision, keys, legacyOutput, context);
  return {
    result: { Checks: [{ Name: 'GIT/GPG', Problems: problems.length > 0 ? problems : null }] },
    description: description || describeSignature(newest),
  };
}

/** Throws with all problems of a check result, one per line. */
export function assertIntegrity(result: SourceIntegrityCheckResult | undefined): void {
  const lines = (result?.Checks ?? []).flatMap(({ Name, Problems }) =>
    (Problems ?? []).map((problem) => `${Name}: ${problem}`),
  );
  if (lines.length > 0) throw new ArgoError('FAILED_PRECONDITION', lines.join('\n'));
}

/** The GPG part of a policy, unless it demands nothing or checks are turned off. */
function activeGpgPolicy(policy: SourceIntegrityGitPolicy): GpgPolicy | undefined {
  return policy.gpg && policy.gpg.mode !== 'none' && isGpgEnabled() ? policy.gpg : undefined;
}

function matchingPolicies(
  integrity: SourceIntegrity | undefined,
  repoUrl: string,
): SourceIntegrityGitPolicy[] {
  return (integrity?.git?.policies ?? []).filter((policy) => {
    const patterns = (policy.repos ?? []).map((repo) => repo.url);
    const isExcluded = patterns.some((url) => url.startsWith('!') && matchGlob(url.slice(1), repoUrl));
    return !isExcluded && patterns.some((url) => !url.startsWith('!') && matchGlob(url, repoUrl));
  });
}

/** Describes unsigned commits and bad signatures, most recent first; a key is only reported once for commits. */
async function describeProblems(
  keys: readonly string[],
  signatures: readonly SignedRevision[],
  context: IntegrityContext,
): Promise<string[]> {
  const problems: string[] = [];
  const reported = new Set<string>();
  const allowed = new Map<string, boolean>();
  for (const signature of signatures) {
    const { revision, status, keyId, author } = signature;
    let reason: string = status;
    if (status === 'signed') {
      const isAllowed = allowed.get(keyId) ?? (await isKeyAllowed(keys, keyId, context));
      allowed.set(keyId, isAllowed);
      if (isAllowed) continue;
      reason = 'signed with unallowed key';
    }
    if (keyId !== '' && isCommitSha(revision)) {
      if (reported.has(keyId)) continue;
      reported.add(keyId);
    }
    problems.push(`Failed verifying revision ${revision} by '${author}': ${reason} (key_id=${keyId})`);
    if (problems.length >= MAX_PROBLEMS) break;
  }
  return problems;
}

/**
 * True when a policy lists the key, or the primary key it belongs to: `git` signs with a subkey when there is one,
 * while policies usually name the primary key.
 */
async function isKeyAllowed(
  keys: readonly string[],
  keyId: string,
  { keyring, logger = silentLogger }: IntegrityContext,
): Promise<boolean> {
  if (listsKey(keys, keyId)) return true;
  if (!isKeyId(keyId)) return false;
  try {
    return listsKey(keys, await keyring.primaryKeyId(keyId));
  } catch (error) {
    logger.debug(`could not resolve primary key for signing key ${keyId}`, { error });
    return false;
  }
}

const listsKey = (keys: readonly string[], keyId: string): boolean =>
  keys.some((key) => {
    try {
      return toKeyId(key) === keyId;
    } catch {
      return false;
    }
  });

const LEGACY_RESULTS: Partial<Record<SignatureStatus, string>> = { signed: 'Good', 'bad signature': 'Bad' };

function describeSignature({ status, author, keyId }: SignedRevision): string {
  if (status === 'unsigned') return 'Revision is not signed.';
  return `${LEGACY_RESULTS[status] ?? 'Invalid'} signature from ${author} key ${keyId}`;
}

/** What `git verify-commit` printed about a signature. */
export interface GitVerification {
  result: 'Good' | 'Bad' | 'Invalid' | 'Unknown';
  message: string;
  date?: string;
  keyId?: string;
  identity?: string;
  trust?: string;
  cipher?: string;
}

/** Explains a problem in the output of `git verify-commit` in the words of older versions; `''` when all is well. */
async function describeLegacyProblem(
  revision: string,
  keys: readonly string[],
  output: string,
  context: IntegrityContext,
): Promise<string> {
  if (output === '') {
    return `Target revision ${revision} in Git is not signed, but a signature is required`;
  }
  const { result, cipher = '', keyId = '', message } = parseGitVerification(output);
  if (result === 'Good') {
    if (await isKeyAllowed(keys, keyId, context)) return '';
    return `Found good signature made with ${cipher} key ${keyId}, but this key is not allowed in AppProject`;
  }
  if (result === 'Invalid') {
    return `Found signature made with ${cipher} key ${keyId}, but verification result was invalid: '${message}'`;
  }
  return `Could not verify commit signature on revision '${revision}', check logs for more information.`;
}

/** Reads the output of `git verify-commit` or `git verify-tag`. */
export function parseGitVerification(output: string): GitVerification {
  const unknown = (message: string): GitVerification => ({ result: 'Unknown', message });
  const lines = output.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines.at(-1) === '') lines.pop();
  const start = lines
    .slice(0, MAX_VERIFICATION_LINES)
    .findIndex((line) => /^gpg: Signature made [a-zA-Z0-9 :]+$/.test(line));
  if (start < 0) {
    if (lines.length >= MAX_VERIFICATION_LINES) {
      return unknown('Too many lines of gpg verify-commit output, abort.');
    }
    return unknown(
      `Could not parse output of verify-commit, no verification data found, lines parsed ${lines.length}.`,
    );
  }
  const endOfText = unknown('Unexpected end-of-file while parsing commit verification output.');
  const [first = '', keyLine, ...rest] = lines.slice(start);
  if (keyLine === undefined) return endOfText;
  const [, cipher, key] = /^gpg:\s+using\s([A-Za-z]+)\skey\s([a-zA-Z0-9]+)$/.exec(keyLine) ?? [];
  if (!cipher || !key) return unknown('Could not parse key ID of commit verification output.');
  if (!isKeyId(key) && !isFingerprint(key))
    return unknown('Invalid PGP key ID found in verification result: ');
  const skipped = rest.findIndex((line) => !/^gpg:\s+issuer\s.+$/.test(line));
  const statusLine = rest[skipped];
  if (statusLine === undefined) return endOfText;
  if (start + skipped + 3 >= MAX_VERIFICATION_LINES) {
    return unknown('Too many lines of gpg verify-commit output, abort.');
  }
  const found = { date: first.slice('gpg: Signature made '.length), cipher, keyId: toKeyId(key) };
  if (statusLine.startsWith("gpg: Can't check signature: ")) {
    return { ...found, result: 'Invalid', identity: 'unknown', trust: 'unknown', message: statusLine };
  }
  const [, state, identity, trust] =
    /^gpg: ([a-zA-Z]+) signature from "([^"]+)" \[([a-zA-Z]+)\]$/.exec(statusLine) ?? [];
  if (!state || !identity || !trust) {
    return unknown('Could not parse result of verify operation, check logs for more information.');
  }
  const word = state.toLowerCase();
  return {
    ...found,
    result: word === 'good' ? 'Good' : word === 'bad' ? 'Bad' : 'Invalid',
    identity,
    trust: isTrustLevel(trust) ? trust : 'unknown',
    message: 'Success verifying the commit signature.',
  };
}

/** Throws unless the output of `git verify-commit` shows a signature. Only for the deprecated `verifyCommit`. */
export function assertLegacySignature(output: string, revision: string): void {
  if (output === '') throw new ArgoError('FAILED_PRECONDITION', `revision ${revision} is not signed`);
  const { result, message } = parseGitVerification(output);
  if (result === 'Unknown') throw new ArgoError('FAILED_PRECONDITION', `UNKNOWN signature: ${message}`);
}
