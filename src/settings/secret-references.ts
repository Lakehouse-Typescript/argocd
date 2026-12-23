/** References to secrets in settings: `$key` for a key of `argocd-secret`, `$secret:key` for other secrets. */
import { trimSpace } from '../gotemplate/text.ts';
import { isObject, type JsonObject, setOwn } from '../json/index.ts';
import type { Logger } from '../log.ts';
import type { Data } from './objects.ts';

/** Changes every text in a JSON value. */
function mapTexts(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((item) => mapTexts(item, change));
  return isObject(value) ? mapFields(value, change) : value;
}

function mapFields(object: JsonObject, change: (text: string) => string): JsonObject {
  const result: JsonObject = {};
  for (const [key, value] of Object.entries(object)) setOwn(result, key, mapTexts(value, change));
  return result;
}

/** Replaces a text that starts with `$` by the secret it names; it stays as it is when there is no such secret. */
export function replaceSecretReference(text: string, secrets: Data, logger: Logger): string {
  if (!text.startsWith('$')) return text;
  const secret = secrets.get(text.slice(1));
  if (secret === undefined) {
    // Without the text: it may be a password that happens to start with a dollar sign.
    logger.warn('secret key does not exist in secret');
    return text;
  }
  return trimSpace(secret);
}

/** A copy of a configuration in which references are replaced by secrets. */
export const replaceSecretReferences = (config: JsonObject, secrets: Data, logger: Logger): JsonObject =>
  mapFields(config, (text) => replaceSecretReference(text, secrets, logger));

/**
 * A copy of the configuration of a connector for Dex, which expands `$NAME` to environment variables: every dollar
 * sign is doubled, except in texts that are the name of an environment variable rather than of a secret.
 */
export const escapeDollarSigns = (config: JsonObject, secrets: Data): JsonObject =>
  mapFields(config, (text) => {
    const isVariable = text.length > 1 && text.startsWith('$') && !secrets.has(text.slice(1));
    return isVariable ? text : text.replaceAll('$', '$$$$');
  });
