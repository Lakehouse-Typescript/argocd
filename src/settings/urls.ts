/** Checks URLs in settings. */
import { ArgoError } from '../errors.ts';
import { parseUrl, type Url, UrlError } from '../gotemplate/url.ts';

/** Parses a URL like Go does. Throws INVALID_ARGUMENT with the text of Go's error. */
export function parseSettingUrl(url: string): Url {
  try {
    return parseUrl(url);
  } catch (error) {
    if (error instanceof UrlError) throw new ArgoError('INVALID_ARGUMENT', error.message);
    throw error;
  }
}

/** Throws INVALID_ARGUMENT unless the text is empty or an `http` or `https` URL. */
export function validateExternalUrl(url: string): void {
  if (url === '') return;
  let scheme: string;
  try {
    ({ scheme } = parseSettingUrl(url));
  } catch (error) {
    throw new ArgoError('INVALID_ARGUMENT', `failed to parse URL: ${(error as Error).message}`);
  }
  if (scheme !== 'http' && scheme !== 'https')
    throw new ArgoError('INVALID_ARGUMENT', 'URL must include http or https protocol');
}
