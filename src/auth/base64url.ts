/** The base64 variant of JSON web tokens and keys, read as strictly as the original does. */
import { ArgoError } from '../errors.ts';

/** Decodes base64url without padding. Line breaks are skipped. Throws INVALID_ARGUMENT for anything else. */
export function decodeBase64Url(text: string): Buffer {
  const wrong = text.search(/[^A-Za-z0-9_\-\r\n]/);
  const digits = text.replace(/[\r\n]/g, '');
  if (wrong !== -1 || digits.length % 4 === 1) {
    const at = wrong === -1 ? text.length - 1 : wrong;
    throw new ArgoError('INVALID_ARGUMENT', `illegal base64 data at input byte ${at}`);
  }
  return Buffer.from(digits, 'base64url');
}
