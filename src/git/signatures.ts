/** Reads what `git` and `gpg` tell about the signatures of commits and tags. */
import { ArgoError } from '../errors.ts';

/** State of a signature, in the words that are shown to the user. */
export type SignatureStatus =
  | 'signed'
  | 'bad signature'
  | 'signed with untrusted key'
  | 'expired signature'
  | 'signed with expired key'
  | 'signed with revoked key'
  | 'signed with key not in keyring'
  | 'unsigned';

/** The signature of one commit or tag. */
export interface SignedRevision {
  /** Commit id or tag name. */
  revision: string;
  status: SignatureStatus;
  /** Id of the signing key; empty when there is no signature. */
  keyId: string;
  date: string;
  /** Author of the commit or tag, with email address. */
  author: string;
}

/** The letters of `%G?` in the formats of `git log`. */
const STATUS_BY_LETTER = new Map<string, SignatureStatus>([
  ['G', 'signed'],
  ['B', 'bad signature'],
  ['U', 'signed with untrusted key'],
  ['X', 'expired signature'],
  ['Y', 'signed with expired key'],
  ['R', 'signed with revoked key'],
  ['E', 'signed with key not in keyring'],
  ['N', 'unsigned'],
]);

/** The status codes of `git verify-tag --raw`. */
const STATUS_BY_CODE = new Map<string, SignatureStatus>([
  ['GOODSIG', 'signed'],
  ['BADSIG', 'bad signature'],
  ['EXPSIG', 'expired signature'],
  ['EXPKEYSIG', 'signed with expired key'],
  ['REVKEYSIG', 'signed with revoked key'],
  ['ERRSIG', 'signed with key not in keyring'],
]);

/** Format for `git rev-list` that {@link parseSignatureList} reads. */
export const SIGNATURE_FORMAT = '--pretty=format:%H%x00%G?%x00%GK%x00%aD%x00%an <%ae>';

/** Reads the list of commits that `git rev-list` prints with {@link SIGNATURE_FORMAT}. */
export function parseSignatureList(output: string, revision: string): SignedRevision[] {
  if (output === '') return [];
  return output.split('\n').map((line) => {
    const [commit, letter = '', keyId, date, author, ...others] = line.split('\0');
    if (!commit || keyId === undefined || date === undefined || author === undefined || others.length > 0) {
      throw new ArgoError('GIT_FAILED', `invalid rev-list output for ${JSON.stringify(revision)}`);
    }
    const status = STATUS_BY_LETTER.get(letter);
    if (!status) {
      throw new ArgoError('GIT_FAILED', `unable to parse VerificationResult from '${letter}'`);
    }
    return checked({ revision: commit, status, keyId, date, author }, revision);
  });
}

/** Reads the output of `git verify-tag --raw`, which ends with an error when there is no good signature. */
export function parseTagStatus(output: string, error: unknown): Pick<SignedRevision, 'status' | 'keyId'> {
  if (error !== undefined) {
    if (output === 'error: no signature found') return { status: 'unsigned', keyId: '' };
    if (!output.includes('[GNUPG:] ERRSIG ')) throw error;
  }
  const pattern = /\[GNUPG:\] (GOODSIG|BADSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|ERRSIG) ([0-9A-F]+) /g;
  for (const line of output.split('\n')) {
    const [match, ...others] = line.matchAll(pattern);
    if (others.length > 0) {
      throw new ArgoError('GIT_FAILED', `too many matches parsing line ${JSON.stringify(line)}`);
    }
    const status = STATUS_BY_CODE.get(match?.[1] ?? '');
    if (status) return { status, keyId: match?.[2] ?? '' };
  }
  throw new ArgoError('GIT_FAILED', `unexpected \`git verify-tag --raw\` output: ${JSON.stringify(output)}`);
}

/** Throws when a field is missing or contradicts the status. */
export function checked(signature: SignedRevision, revision: string): SignedRevision {
  const problem = problemOf(signature);
  if (problem === undefined) return signature;
  const place = `${JSON.stringify(revision)} at ${JSON.stringify(signature.revision)}`;
  throw new ArgoError('GIT_FAILED', `failed building revision gpg signature info for ${place}: ${problem}`);
}

function problemOf({ revision, status, keyId, date, author }: SignedRevision): string | undefined {
  if (revision === '') return 'no revision specified';
  if (date === '') return 'no date specified';
  if (author === '') return 'no author specified';
  if (status === 'unsigned') {
    return keyId === '' ? undefined : `a gpg signing key id "${keyId}" specified for unsigned commit`;
  }
  return /[0-9a-zA-Z]{16}/.test(keyId) ? undefined : `invalid gpg signing key "${keyId}"`;
}
