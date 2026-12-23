/** The values of a Helm chart: finds value files, and lists the parameters they have. */
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { ApplicationSourceHelm, Env, RefTarget } from '../api/types.ts';
import { ArgoError, errorMessage, wrapError } from '../errors.ts';
import { fileErrorCode, fileErrorText, isMissing, statIfExists } from '../files.ts';
import { globDoublestar } from '../git/doublestar.ts';
import { readBody, sendRequest } from '../git/http.ts';
import { normalizeGitUrl } from '../git/url.ts';
import { formatFloat, quote } from '../gotemplate/strconv.ts';
import { isObject } from '../json/index.ts';
import type { Logger } from '../log.ts';
import { parseYaml } from '../yaml/index.ts';
import { substitute } from './environment.ts';
import { isInside, type ResolvedValueFile, resolveValueFile, type TempPaths, walk } from './files.ts';

/** Where the value files of an application can be. */
export interface ValueFileContext {
  appPath: string;
  /** Root of the repository. */
  root: string;
  env: Env;
  /** Schemes that URLs of value files may have. */
  allowedSchemes: readonly string[];
  /** Other sources of the application, by `$name`. */
  refSources: Readonly<Record<string, RefTarget>> | undefined;
  /** Where the repositories of the other sources are checked out. */
  repositories: TempPaths | undefined;
  logger: Logger;
}

/** A pattern for value files matches nothing. The files may still be added later. */
export class ValueFileGlobError extends ArgoError {
  constructor(pattern: string) {
    super('NOT_FOUND', `values file glob ${quote(pattern)} matched no files`);
    this.name = 'ValueFileGlobError';
  }
}

/** The `$name` at the start of a value file path that names another source. */
export const referenceOf = (file: string): string | undefined =>
  file.startsWith('$') ? file.split('/', 1)[0] : undefined;

/** Finds one file, in the repository of another source when the path names one. */
export async function resolveFile(
  file: string,
  context: ValueFileContext,
): Promise<ResolvedValueFile & { root: string }> {
  const { appPath, root, env, allowedSchemes, refSources, repositories, logger } = context;
  const reference = referenceOf(file);
  const target =
    reference !== undefined && refSources && Object.hasOwn(refSources, reference)
      ? refSources[reference]
      : undefined;
  if (reference === undefined || target === undefined) {
    const found = await resolveValueFile(appPath, root, substitute(file, env), allowedSchemes, logger);
    return { ...found, root };
  }
  const url = target.Repo.repo ?? '';
  const repository = repositories?.find(normalizeGitUrl(url));
  if (repository === undefined) throw new ArgoError('NOT_FOUND', `failed to find repo ${quote(url)}`);
  // Variables are replaced after the name of the source, which looks like one itself, was taken away.
  const path = substitute(file.slice(reference.length), env);
  try {
    const found = await resolveValueFile(repository, repository, path, allowedSchemes, logger);
    return { path: found.path, isRemote: false, root: repository };
  } catch (error) {
    throw wrapError('error resolving value file path', error);
  }
}

/**
 * The value files of an application in the order in which Helm must read them. Patterns are replaced by the files
 * they match, except for those that are also listed by name.
 */
export async function resolveValueFiles(
  helm: Pick<ApplicationSourceHelm, 'valueFiles' | 'ignoreMissingValueFiles'>,
  context: ValueFileContext,
): Promise<string[]> {
  const { logger } = context;
  const files: { name: string; path: string; root: string; isPattern: boolean; isRemote: boolean }[] = [];
  for (const name of helm.valueFiles ?? []) {
    try {
      const found = await resolveFile(name, context);
      files.push({ ...found, name, isPattern: !found.isRemote && /[*?[]/.test(found.path) });
    } catch (error) {
      throw wrapError('error resolving value file path', error);
    }
  }
  const explicit = new Set(files.filter((file) => !file.isPattern).map((file) => file.path));
  const result = new Set<string>();
  for (const { name, path, root, isPattern, isRemote } of files) {
    if (isPattern) {
      const matches = await expandPattern(name, path, root);
      if (matches.length === 0 && !helm.ignoreMissingValueFiles) throw new ValueFileGlobError(name);
      for (const match of matches) if (!explicit.has(match)) result.add(match);
    } else if (!isRemote && helm.ignoreMissingValueFiles && !(await statIfExists(path))) {
      logger.debug(` ${path} values file does not exist`);
    } else result.add(path);
  }
  logger.info(`resolved value files: [${[...result].join(' ')}]`);
  return [...result];
}

async function expandPattern(name: string, path: string, root: string): Promise<string[]> {
  // Only the part of the path before the first special character is a fixed directory.
  const slash = path.lastIndexOf('/', path.search(/[*?[{\\]/));
  const base = path.slice(0, slash) || '/';
  let matches: string[];
  try {
    matches = globDoublestar(base, path.slice(slash + 1)).map((match) => join(base, match));
  } catch (error) {
    throw wrapError(`error expanding glob pattern ${quote(name)}`, error);
  }
  const realRoot = await realpath(root);
  for (const match of matches) {
    if (!isInside(await realpath(match), realRoot)) {
      throw new ArgoError(
        'INVALID_ARGUMENT',
        `glob pattern ${quote(name)}: glob match ${quote(match)} resolved to outside repository root`,
      );
    }
  }
  return matches;
}

/** Limits for value files from the internet. */
const MAX_REMOTE_BYTES = 32 * 1024 * 1024;
const REMOTE_TIMEOUT_MS = 60_000;

/**
 * The parameters in value files by path, such as `image.tag` or `hosts[0]`; later files win.
 *
 * @param defaults The values of the chart itself.
 */
export async function valueFileParameters(
  defaults: string | undefined,
  files: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const texts = defaults === undefined ? [] : [defaults];
  for (const file of files) {
    try {
      const text = await readValueFile(file, signal);
      if (text !== undefined) texts.push(text);
    } catch (error) {
      throw new ArgoError('INVALID_ARGUMENT', `failed to read value file ${file}: ${fileErrorText(error)}`);
    }
  }
  const parameters = new Map<string, string>();
  for (const text of texts) {
    let values: unknown;
    try {
      values = parseYaml(text);
    } catch (error) {
      throw new ArgoError('YAML_INVALID', `failed to parse values: ${errorMessage(error)}`);
    }
    if (values === null) continue;
    if (!isObject(values)) {
      throw new ArgoError('YAML_INVALID', 'failed to parse values: the values of a chart must be an object');
    }
    addParameters(values, '', parameters);
  }
  return parameters;
}

async function readValueFile(file: string, signal: AbortSignal | undefined): Promise<string | undefined> {
  if (/^https?:\/\//i.test(file)) {
    const response = await sendRequest({ url: file, timeoutMs: REMOTE_TIMEOUT_MS, signal });
    return (await readBody(response, MAX_REMOTE_BYTES)).toString('utf8');
  }
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error) || fileErrorCode(error) === 'EACCES') return undefined;
    throw error;
  }
}

function addParameters(value: unknown, path: string, parameters: Map<string, string>): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) addParameters(item, `${path}[${index}]`, parameters);
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      addParameters(item, path === '' ? key : `${path}.${key}`, parameters);
    }
  } else parameters.set(path, scalarText(value));
}

function scalarText(value: unknown): string {
  if (value === null) return '<nil>';
  if (typeof value === 'number' || typeof value === 'bigint') return formatFloat(Number(value), 'g', -1);
  return String(value);
}

/** The files with `values` in their name in the directory of a chart, relative to it. */
export async function listValueFiles(appPath: string, signal?: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  for await (const { relativePath, entry } of walk(appPath, undefined, signal)) {
    const isYaml = ['.yaml', '.yml'].includes(extname(entry.name).toLowerCase());
    if (isYaml && entry.name.includes('values')) files.push(relativePath);
  }
  return files;
}

/** The content of a file; `undefined` when it is a directory or does not exist. */
export async function readFileIfExists(path: string): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info || info.isDirectory()) return undefined;
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    throw new ArgoError('INTERNAL', `error reading file from ${path}: ${fileErrorText(error)}`);
  }
}
