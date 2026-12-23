/** Pairs such as `--label team=blue`. */
import { ArgoError } from '../errors.ts';

/** Splits at the first `=`. The second part is `undefined` when there is none. */
export function splitPair(text: string): [name: string, value: string | undefined] {
  const at = text.indexOf('=');
  return at < 0 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
}

/** Reads texts of the form `key=value`. Throws when one has none or several `=`. */
export function parseLabels(texts: readonly string[]): Record<string, string> {
  const labels = new Map<string, string>();
  for (const text of texts) {
    const [key = '', value, ...rest] = text.split('=');
    if (value === undefined || rest.length > 0)
      throw new ArgoError('INVALID_ARGUMENT', `labels should have key=value, but instead got: ${text}`);
    labels.set(key, value);
  }
  return Object.fromEntries(labels);
}

/** Puts an item in place of the first one that matches, or at the end. */
export function replaceOrAdd<T>(items: readonly T[], item: T, matches: (other: T) => boolean): T[] {
  const index = items.findIndex(matches);
  return index < 0 ? [...items, item] : items.with(index, item);
}
