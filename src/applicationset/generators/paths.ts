/** The parameters that directories and files of a repository give, shared by the Git and OCI generators. */
import type { GitDirectoryGeneratorItem, GitGenerator } from '../../api/types.ts';
import { errorMessage, wrapError } from '../../errors.ts';
import { matchPath } from '../../glob/index.ts';
import { sanitizeName, stringSlice } from '../../gotemplate/index.ts';
import { compareStrings, setOwn } from '../../json/index.ts';
import type { Logger } from '../../log.ts';
import { flattenParams, type Params } from '../params.ts';
import { decodeYamlObjectOrObjects } from './decode.ts';
import { addValues, emptyGenerator, type GeneratorContext } from './types.ts';

/** Reads the repository of a generator. */
export interface PathSource {
  /** The name of the source in error messages. */
  readonly kind: 'git' | 'oci';
  listDirectories(): Promise<readonly string[]>;
  /** The contents of files that match a glob, by path. */
  getFiles(pattern: string): Promise<Readonly<Record<string, Uint8Array>>>;
}

/** Which paths to use. */
export type PathSpec = Pick<GitGenerator, 'repoURL' | 'directories' | 'files' | 'pathParamPrefix' | 'values'>;

/** One set of parameters for each directory, or for each object in the files. Directories win when both are given. */
export async function pathParams(
  spec: PathSpec,
  source: PathSource,
  context: GeneratorContext,
): Promise<Params[]> {
  const { directories = [], files = [] } = spec;
  if (directories.length === 0 && files.length === 0) throw emptyGenerator();
  if (directories.length > 0 && files.length > 0)
    context.logger.warn(
      "both 'directories' and 'files' are set in the generator spec; 'directories' takes precedence and 'files' will be ignored",
    );
  try {
    return await (directories.length > 0 ? directoryParams : fileParams)(spec, source, context);
  } catch (error) {
    throw wrapError(`error generating params from ${source.kind}`, error);
  }
}

async function directoryParams(
  spec: PathSpec,
  source: PathSource,
  context: GeneratorContext,
): Promise<Params[]> {
  let paths: readonly string[];
  try {
    paths = await source.listDirectories();
  } catch (error) {
    throw wrapError(`error getting directories from ${source.kind}`, error);
  }
  context.logger.info('applications result from the repo service', {
    total: paths.length,
    repoURL: spec.repoURL,
  });
  const selected = filterPaths(spec.directories ?? [], paths, context.logger);
  return selected.map((path) => {
    const isGoTemplate = context.appSet.spec.goTemplate === true;
    const params = pathParameters(path, undefined, spec.pathParamPrefix, isGoTemplate);
    try {
      return addValues(params, spec.values, context);
    } catch (error) {
      throw wrapError('error generating params from apps: failed to append templated values', error);
    }
  });
}

/** The paths that one of the patterns includes and none excludes. */
function filterPaths(
  patterns: readonly GitDirectoryGeneratorItem[],
  paths: readonly string[],
  logger: Logger,
): string[] {
  const matches = (path: string, pattern: string): boolean => {
    try {
      return matchPath(pattern, path);
    } catch (error) {
      logger.error('error while matching appPath to requestedPath', {
        requestedPath: pattern,
        appPath: path,
        error: errorMessage(error),
      });
      return false;
    }
  };
  return paths.filter((path) => {
    const matching = patterns.filter((pattern) => matches(path, pattern.path));
    return matching.length > 0 && !matching.some(({ exclude }) => exclude);
  });
}

async function fileParams(spec: PathSpec, source: PathSource, context: GeneratorContext): Promise<Params[]> {
  const { files = [] } = spec;
  const contents = new Map<string, Uint8Array>();
  for (const { path } of files.filter(({ exclude }) => !exclude))
    for (const [name, content] of Object.entries(await source.getFiles(path))) contents.set(name, content);
  for (const { path } of files.filter(({ exclude }) => exclude))
    for (const name of Object.keys(await source.getFiles(path))) contents.delete(name);
  const sorted = [...contents].sort(([a], [b]) => compareStrings(a, b));
  return sorted.flatMap(([path, content]) => {
    try {
      return paramsOfFile(path, content, spec, context);
    } catch (error) {
      throw wrapError(`unable to process file '${path}' from repository '${spec.repoURL}'`, error);
    }
  });
}

function paramsOfFile(
  path: string,
  content: Uint8Array,
  spec: PathSpec,
  context: GeneratorContext,
): Params[] {
  const isGoTemplate = context.appSet.spec.goTemplate === true;
  let objects: Params[];
  try {
    objects = decodeYamlObjectOrObjects(Buffer.from(content).toString('utf8'));
  } catch (error) {
    throw wrapError('unable to parse file', error);
  }
  const directory = dirName(path);
  const name = baseName(path);
  return objects.map((object) => {
    const params = {
      ...(isGoTemplate ? object : flattenParams(object)),
      ...pathParameters(directory, name, spec.pathParamPrefix, isGoTemplate),
    };
    try {
      return addValues(params, spec.values, context);
    } catch (error) {
      throw wrapError('failed to append templated values', error);
    }
  });
}

/** The parameters about a path itself, and about a file in it. */
function pathParameters(
  path: string,
  filename: string | undefined,
  prefix: string | undefined,
  isGoTemplate: boolean,
): Params {
  const basename = baseName(path);
  const details = {
    basename,
    basenameNormalized: sanitizeName(basename),
    ...(filename !== undefined && { filename, filenameNormalized: sanitizeName(baseName(filename)) }),
  };
  const params: Params = {};
  const segments = path.split('/');
  if (isGoTemplate) {
    const value = { path, ...details, segments: stringSlice(segments) };
    if (prefix) setOwn(params, prefix, { path: value });
    else params['path'] = value;
    return params;
  }
  const name = prefix ? `${prefix}.path` : 'path';
  params[name] = path;
  for (const [key, value] of Object.entries(details)) params[`${name}.${key}`] = value;
  for (const [index, segment] of segments.entries())
    if (segment !== '') params[`${name}[${index}]`] = segment;
  return params;
}

/** `path.Base` of Go. */
function baseName(path: string): string {
  if (path === '') return '.';
  return path.split('/').findLast((part) => part !== '') ?? '/';
}

/** `path.Dir` of Go. */
function dirName(path: string): string {
  const isRooted = path.startsWith('/');
  const parts: string[] = [];
  for (const part of path.split('/').slice(0, -1)) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.length > 0 && parts.at(-1) !== '..') parts.pop();
    else if (!isRooted) parts.push(part);
  }
  return (isRooted ? '/' : '') + parts.join('/') || '.';
}
