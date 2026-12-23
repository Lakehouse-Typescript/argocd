/** Reads streams of several documents, like the `YAMLOrJSONDecoder` of Kubernetes and `SplitYAML` of Argo CD. */
import { ArgoError, wrapError } from '../errors.ts';
import { isSpace, trimSpace } from '../gotemplate/text.ts';
import { isObject, stringifyJson } from '../json/index.ts';
import { decodeTree } from './decoder.ts';
import { JsonStream, JsonSyntaxError } from './json-stream.ts';
import { parseTree } from './parser.ts';

/** The original looks for a `{` in so many bytes to find out whether a stream is JSON. */
const PEEKED_BYTES = 4096;

/**
 * Parses the first YAML document of a text. JSON input is accepted too. An empty text gives `null`.
 *
 * The messages of its errors are those of go-yaml.
 */
export function parseYaml(text: string): unknown {
  const root = parseTree(text);
  return root === undefined ? null : decodeTree(root);
}

/** Like {@link parseYaml}, with the words that Kubernetes puts in front of the errors of go-yaml. */
export function parseKubernetesYaml(text: string): unknown {
  try {
    return parseYaml(text);
  } catch (error) {
    if (error instanceof ArgoError) throw wrapError('error converting YAML to JSON', error);
    throw error;
  }
}

/**
 * Splits a stream of YAML documents, or of JSON values one after another, into the JSON text of each document.
 * Empty documents are left out.
 */
export function splitYaml(text: string): string[] {
  return readAll(text).map(({ json, value }) => json ?? stringifyJson(value));
}

/** Parses all documents of a stream of YAML documents, or of JSON values one after another, except empty ones. */
export function parseYamlDocuments(text: string): unknown[] {
  return readAll(text).map((document) => {
    // The original converts each document to JSON, and then parses that as YAML once more.
    if (document.json === undefined && isStable(document.value)) return document.value;
    try {
      return parseKubernetesYaml(document.json ?? stringifyJson(document.value));
    } catch (error) {
      throw wrapError('failed to unmarshal manifest', error);
    }
  });
}

/** A document of a stream: its text when it is JSON, or else its value. */
interface Document {
  readonly json?: string;
  readonly value?: unknown;
}

function readAll(text: string): Document[] {
  try {
    return [...readDocuments(text)].filter(({ json, value }) => json !== 'null' && value !== null);
  } catch (error) {
    throw wrapError('failed to unmarshal manifest', error);
  }
}

/** Text that starts like a JSON object is read as JSON until that fails. Then YAML follows, up to the end. */
function* readDocuments(text: string): Generator<Document> {
  let rest = text;
  let failure: unknown;
  if (startsLikeJson(text)) {
    const stream = new JsonStream(text);
    for (let count = 0; ; count++) {
      let json: string | undefined;
      try {
        json = stream.next();
      } catch (error) {
        if (count > 1) throw error;
        failure = withOffset(error);
        break;
      }
      if (json === undefined) return;
      yield { json };
    }
    const start = findYamlStart(text, stream.end);
    if (start === undefined) throw failure;
    rest = text.slice(start);
  }
  try {
    for (const part of splitLines(rest)) {
      yield { value: parseKubernetesYaml(part) };
      failure = undefined;
    }
  } catch (error) {
    // When it is not clear which format was meant, the original reports the first failure.
    throw failure ?? error;
  }
}

function startsLikeJson(text: string): boolean {
  let start = 0;
  while (start < PEEKED_BYTES && isSpace(text.charCodeAt(start))) start++;
  return text[start] === '{' && Buffer.byteLength(text.slice(0, start)) < PEEKED_BYTES;
}

function withOffset(error: unknown): unknown {
  if (!(error instanceof JsonSyntaxError) || error.offset === undefined) return error;
  return new ArgoError('YAML_INVALID', `json: offset ${error.offset}: ${error.message}`, { cause: error });
}

/** Skips the rest of the line after a JSON value if it is empty. `undefined` when too little text follows. */
function findYamlStart(text: string, from: number): number | undefined {
  for (let i = from; ; i++) {
    if (Buffer.byteLength(text.slice(i, i + 4)) < 4 || text[i] === '\ufffd') return undefined;
    if (!isSpace(text.charCodeAt(i))) return i;
    if (text[i] === '\n') return i + 1;
  }
}

/** Splits a text at lines that start with `---`, where only a comment may follow. */
function* splitLines(source: string): Generator<string> {
  let text = source.replaceAll('\r\n', '\n');
  if (!text.endsWith('\n')) text += '\n';
  for (let start = 0; start < text.length; ) {
    // In the first line of a document, `---` belongs to it.
    if (text.startsWith('---', start)) checkSeparator(text, start);
    const end = text.indexOf('\n---', start) + 1;
    if (end === 0) {
      yield text.slice(start);
      return;
    }
    checkSeparator(text, end);
    yield text.slice(start, end);
    start = text.indexOf('\n', end) + 1;
  }
}

function checkSeparator(text: string, start: number): void {
  const rest = trimSpace(text.slice(start + 3, text.indexOf('\n', start)));
  if (rest === '' || rest.startsWith('#')) return;
  throw new ArgoError('YAML_INVALID', `invalid Yaml document separator: ${rest}`);
}

/** YAML forbids these characters, or takes them as line breaks, but JSON writes them as they are. */
const UNSTABLE = /[\x7f-\x9f\ufffe\uffff]/;
/** Keys in YAML may have 1024 characters. JSON may need six for one. */
const LONGEST_STABLE_KEY = 170;

/** Whether YAML reads the JSON text of a value as the same value. */
function isStable(value: unknown): boolean {
  if (typeof value === 'string') return !UNSTABLE.test(value);
  if (Array.isArray(value)) return value.every(isStable);
  if (!isObject(value)) return !Object.is(value, -0);
  return Object.keys(value).every(
    (key) => key.length <= LONGEST_STABLE_KEY && !UNSTABLE.test(key) && isStable(value[key]),
  );
}
