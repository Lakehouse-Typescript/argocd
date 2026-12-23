/** Splitting of settings such as `ARGOCD_OPTS` into words. */
import { ArgoError } from '../errors.ts';

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);

/** Splits a text at white space like a shell, with quotes and backslashes, but without any expansion. */
export function splitWords(text: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] ?? '';
    if (/[ \n\t]/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (char === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) throw invalid('Unterminated single-quoted string');
      word = (word ?? '') + text.slice(i + 1, end);
      i = end;
    } else if (char === '"') {
      const quoted = /^(?:[^"\\]|\\.)*"/s.exec(text.slice(i + 1))?.[0];
      if (quoted === undefined) throw invalid('Unterminated double-quoted string');
      word =
        (word ?? '') +
        quoted.slice(0, -1).replace(/\\([$`"\n\\])/g, (_, next) => (next === '\n' ? '' : next));
      i += quoted.length;
    } else if (char === '\\') {
      const next = text[++i];
      if (next === undefined) throw invalid('Unterminated backslash-escape');
      if (next !== '\n') word = (word ?? '') + next;
    } else word = (word ?? '') + char;
  }
  if (word !== undefined) words.push(word);
  return words;
}
