/** Reads Kubernetes objects from generated and committed text the way the original does. */
import { ArgoError, errorMessage, wrapError } from '../errors.ts';
import { isObject, type JsonObject, own, parseJson, setOwn, stringifyJson } from '../json/index.ts';
import { parseYaml } from '../yaml/index.ts';
import { jsonProblem } from './json-text.ts';

/** The objects of a text up to its first error. */
export interface ParsedManifests {
  objects: JsonObject[];
  error?: ArgoError;
}

/** Integers of 64 bits stay exact in Kubernetes objects; larger ones are floating-point numbers. */
function limitIntegers(value: unknown): unknown {
  if (typeof value === 'bigint') return BigInt.asIntN(64, value) === value ? value : Number(value);
  if (Array.isArray(value)) return value.map(limitIntegers);
  if (!isObject(value)) return value;
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(value)) setOwn(result, key, limitIntegers(item));
  return result;
}

const readJson = (text: string): unknown => {
  const value = parseJson(text);
  return HUGE_INTEGER.test(text) ? limitIntegers(value) : value;
};
const readYaml = (text: string): unknown => {
  let value: unknown;
  try {
    value = parseYaml(text);
  } catch (error) {
    throw wrapError('error converting YAML to JSON', error);
  }
  return HUGE_INTEGER.test(text) ? limitIntegers(value) : value;
};
const HUGE_INTEGER = /[0-9_]{19}|0[bxBX]/;

/** Reads all objects of a YAML text with several documents, or of several JSON objects one after the other. */
export function parseManifests(text: string): ParsedManifests {
  const objects: JsonObject[] = [];
  try {
    for (const { value, source } of readDocuments(text)) {
      if (value !== null) objects.push(requireKind(value, source));
    }
    return { objects };
  } catch (error) {
    const message = `failed to unmarshal manifest: ${errorMessage(error)}`;
    return { objects, error: new ArgoError('YAML_INVALID', message, { cause: error }) };
  }
}

/** Reads the output of a tool that generates manifests. Throws when any part of it is not a Kubernetes object. */
export function readManifests(output: string): JsonObject[] {
  const { objects, error } = parseManifests(output);
  if (error) throw error;
  return objects;
}

/** A document of a stream. `source` is its JSON text when it came as JSON. */
interface Document {
  value: unknown;
  source?: string;
}

function* readDocuments(text: string): Generator<Document> {
  let rest = text;
  let failure: unknown;
  // Text that starts like a JSON object is read as JSON until that fails.
  for (let count = 0; /^\s*\{/.test(rest) || (count > 0 && rest.trim() !== ''); count++) {
    let document: Document;
    try {
      const source = firstJsonValue(rest);
      const value = readJson(source);
      requireKind(value, source);
      document = { value, source };
      rest = rest.slice(source.length);
    } catch (error) {
      failure =
        error instanceof SyntaxError ? new ArgoError('YAML_INVALID', `json: ${jsonProblem(rest)}`) : error;
      if (count > 1) throw failure;
      rest = rest.replace(/^[^\S\n]*\n?/, '');
      break;
    }
    yield document;
  }
  try {
    for (const document of splitDocuments(rest)) yield { value: readYaml(document) };
  } catch (error) {
    // It is not clear which format was meant. The original reports the first failure.
    throw failure ?? error;
  }
}

/** Splits a text at lines with `---`, where only a comment may follow. */
function* splitDocuments(text: string): Generator<string> {
  let start = 0;
  for (const match of text.matchAll(/^---(.*)(?:\n|$)/gm)) {
    const [line, after = ''] = match;
    const rest = after.trim();
    if (rest !== '' && !rest.startsWith('#'))
      throw new ArgoError('YAML_INVALID', `invalid Yaml document separator: ${rest}`);
    if (match.index > start) yield text.slice(start, match.index);
    start = match.index + line.length;
  }
  if (start < text.length) yield text.slice(start);
}

/** The text of the JSON object at the start, including the space before it. */
function firstJsonValue(text: string): string {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (char === '{' || char === '[') depth++;
    else if ((char === '}' || char === ']') && --depth === 0) return text.slice(0, i + 1);
  }
  return text;
}

/** An object without a kind is no manifest. The message shows it in the form the original has at hand. */
function requireKind(value: unknown, source: string | undefined): JsonObject {
  const wrong = (problem: string): ArgoError =>
    new ArgoError(
      'YAML_INVALID',
      source === undefined ? `error unmarshaling JSON: while decoding JSON: ${problem}` : problem,
    );
  if (!isObject(value))
    throw wrong(`json: cannot unmarshal ${jsonTypeOf(value)} into Go value of type map[string]interface {}`);
  if (!hasKind(value)) throw wrong(`Object 'Kind' is missing in '${source?.trim() ?? stringifyJson(value)}'`);
  return value;
}

/** An API version with more than one slash hides the kind as well. */
const hasKind = (value: JsonObject): boolean => {
  const [kind, apiVersion] = [own(value, 'kind'), own(value, 'apiVersion')];
  const isBroken = typeof apiVersion === 'string' && apiVersion.split('/').length > 2;
  return typeof kind === 'string' && kind !== '' && !isBroken;
};

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'boolean') return 'bool';
  return typeof value === 'bigint' ? 'number' : typeof value;
}

/** Reads the only object of a JSON file. The second result is true when more values follow, which are not read. */
export function parseJsonManifest(text: string): [object: JsonObject | undefined, hasMore: boolean] {
  try {
    return [readJsonObject(readJson(text), text.trim()), false];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const source = firstJsonValue(text);
  const following = text.slice(source.length).trimStart();
  if (following !== '') {
    try {
      return [readJsonObject(readJson(source), source.trim()), !/^[\]}]/.test(following)];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new ArgoError('YAML_INVALID', jsonProblem(text));
}

/** Reads what a Jsonnet program returns: one object or a list of them. */
export function parseJsonnetManifests(text: string): JsonObject[] {
  const value = readJson(text);
  const items = Array.isArray(value) ? value : [value];
  const objects = items.filter((item) => item !== null);
  if (Array.isArray(value) && objects.some((item) => !isObject(item) || !hasKind(item)))
    requireKind(value, text);
  return objects.map((item) => requireKind(item, text));
}

function readJsonObject(value: unknown, source: string): JsonObject | undefined {
  // The original accepts everything that could also be the manifest of an OCI image.
  if (isObject(value) && !hasKind(value) && isLikeOciManifest(value)) return value;
  return value === null ? undefined : requireKind(value, source);
}

const isRecordOf = (type: string, value: unknown): boolean =>
  value === undefined || (isObject(value) && Object.values(value).every((item) => typeof item === type));
const isOptional = (type: string, value: unknown): boolean =>
  value === undefined || value === null || typeof value === type;

const isLikeDescriptor = (value: unknown): boolean =>
  value === undefined ||
  (isObject(value) &&
    ['mediaType', 'digest', 'artifactType', 'data'].every((key) => isOptional('string', own(value, key))) &&
    isOptional('number', own(value, 'size')) &&
    isRecordOf('string', own(value, 'annotations')));

function isLikeOciManifest(value: JsonObject): boolean {
  const layers = own(value, 'layers') ?? [];
  return (
    isOptional('number', own(value, 'schemaVersion')) &&
    ['mediaType', 'artifactType'].every((key) => isOptional('string', own(value, key))) &&
    isLikeDescriptor(own(value, 'config')) &&
    isLikeDescriptor(own(value, 'subject')) &&
    isRecordOf('string', own(value, 'annotations')) &&
    Array.isArray(layers) &&
    layers.every(isLikeDescriptor)
  );
}
