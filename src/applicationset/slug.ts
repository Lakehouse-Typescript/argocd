/** Slugs of branch names, as `github.com/gosimple/slug` makes them. */
import { brotliDecompressSync } from 'node:zlib';
import { toLower, trimSpace } from '../gotemplate/text.ts';
import { TRANSLITERATIONS } from './transliteration-data.ts';

/** Leaves room for a prefix and a suffix in the name of a Kubernetes object. */
const MAX_LENGTH = 50;

const SUBSTITUTES: Readonly<Record<string, string>> = {
  '&': 'and',
  '@': 'at',
  '"': '',
  "'": '',
  '\u2019': '',
  _: '-',
};

let transliterations: string[] | undefined;

/** Writes a character with letters from `a` to `z`; `''` when there is no way to do that. */
function transliterate(char: string): string {
  transliterations ??= brotliDecompressSync(Buffer.from(TRANSLITERATIONS, 'base64'))
    .toString('latin1')
    .split('\n');
  return transliterations[(char.codePointAt(0) ?? 0) - 0x80] ?? '';
}

/** A short text with letters, digits and dashes only that can be part of a host name. */
export function branchSlug(branch: string): string {
  const slug = toLower(
    trimSpace(branch)
      .replace(/[&@"'_\u2019]/g, (char) => SUBSTITUTES[char] ?? '')
      .replace(/[^\0-\x7f]/gu, transliterate),
  )
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|(?<![-_])[-_]+$/g, '');
  if (slug.length <= MAX_LENGTH) return slug;
  const cut = slug.lastIndexOf('-', MAX_LENGTH);
  return slug.slice(0, cut < 0 ? MAX_LENGTH : cut);
}
