/** Manifests from a plain directory with YAML, JSON and Jsonnet files. */
import { isUtf8 } from 'node:buffer';
import type { Stats } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, relative } from 'node:path';
import type { ApplicationSourceDirectory, ApplicationSourceJsonnet, Env, JsonnetVar } from '../api/types.ts';
import { ArgoError, errorMessage } from '../errors.ts';
import { isMissing } from '../files.ts';
import { matchGlob } from '../glob/index.ts';
import type { JsonObject } from '../json/index.ts';
import { evaluateJsonnetFile, type Variables } from '../jsonnet/index.ts';
import type { Logger } from '../log.ts';
import { StatusError, wrapCause } from '../settings/status-error.ts';
import { substitute } from './environment.ts';
import { isInside, resolveDirectory, walk } from './files.ts';
import { parseJsonManifest, parseJsonnetManifests, parseManifests } from './manifests.ts';

/** Files with this text are no manifests. */
const SKIP_MARKER = '+argocd:skip-file-rendering';
const MANIFEST_NAME = /^.*\.(?:yaml|yml|json|jsonnet)$/;

/** Where and how to look for manifests. */
export interface DirectoryRequest {
  /** Directory of the application. */
  appPath: string;
  /** Root of the repository; links and imports must not leave it. */
  root: string;
  options: ApplicationSourceDirectory;
  /** Variables for the Jsonnet parameters. */
  env: Env;
  /** False when Jsonnet files are left out. */
  isJsonnetEnabled: boolean;
  /** Limit for the size of all YAML and JSON files together; 0 means no limit. */
  maxCombinedSize: number;
  logger: Logger;
  signal?: AbortSignal | undefined;
}

interface ManifestFile {
  path: string;
  name: string;
  /** Content of the file; not set for Jsonnet, which loads files itself. */
  text: string | undefined;
}

/** Reads all manifests of a directory, in the order of the file names. */
export async function directoryManifests(request: DirectoryRequest): Promise<JsonObject[]> {
  let files: ManifestFile[];
  try {
    files = await findManifestFiles(request);
  } catch (error) {
    throw wrapCause('failed to get potentially valid manifests', error);
  }
  const objects: JsonObject[] = [];
  for (const file of files) {
    if (file.text !== undefined) objects.push(...readManifestFile(file.name, file.text));
    else if (request.isJsonnetEnabled) objects.push(...(await evaluateFile(file, request)));
  }
  return objects;
}

async function findManifestFiles(request: DirectoryRequest): Promise<ManifestFile[]> {
  const { appPath, options, maxCombinedSize, logger, signal } = request;
  if (options.disableExtensionFilter && !options.include && !options.exclude) {
    logger.warn(
      'disableExtensionFilter is enabled without include or exclude; all files in the directory will be read and considered as manifests',
    );
  }
  const files: ManifestFile[] = [];
  let combinedSize = 0;
  // An application that is a link itself has no files, as in the original.
  if ((await lstat(appPath)).isSymbolicLink()) return files;
  for await (const { path, relativePath, entry } of walk(appPath, () => !options.recurse, signal)) {
    if (entry.isDirectory() || (!options.disableExtensionFilter && !MANIFEST_NAME.test(entry.name))) continue;
    try {
      const info = await manifestInfo(path, relativePath, entry.isSymbolicLink(), request);
      if (!info || !isSelected(relativePath, options, logger)) continue;
      const text = await readText(path);
      if (text.includes(SKIP_MARKER)) continue;
      // Jsonnet has limits of its own.
      const isJsonnet = entry.name.endsWith('.jsonnet');
      if (!isJsonnet) combinedSize += info.size;
      if (maxCombinedSize > 0 && combinedSize > maxCombinedSize) throw new CombinedSizeError();
      files.push({ path, name: entry.name, text: isJsonnet ? undefined : text });
    } catch (error) {
      if (error instanceof CombinedSizeError) throw error;
      throw wrapCause(`invalid manifest file ${JSON.stringify(path)}`, error);
    }
  }
  return files;
}

/** The files of an application are larger than allowed. */
class CombinedSizeError extends ArgoError {
  constructor() {
    super('MANIFEST_GENERATION_FAILED', 'exceeded max combined manifest file size');
  }
}

/** Information about a regular file, or the one a link points to; `undefined` for other things. */
async function manifestInfo(
  path: string,
  relativePath: string,
  isLink: boolean,
  { root, logger }: DirectoryRequest,
): Promise<Stats | undefined> {
  const name = JSON.stringify(relativePath);
  const skip = (reason: string): undefined => {
    logger.warn(`skipping manifest file ${JSON.stringify(path)}: ${reason}`);
    return undefined;
  };
  let target = path;
  if (isLink) {
    try {
      target = await realpath(path);
    } catch (error) {
      if (isMissing(error)) return skip(`destination of symlink ${name} is missing`);
      throw wrapCause(`failed to evaluate symlink at ${name}`, error);
    }
    if (!isInside(target, await realpath(root))) {
      throw new ArgoError('INVALID_ARGUMENT', `illegal filepath in symlink at ${name}`);
    }
  }
  const info = await stat(target);
  if (info.isFile()) return info;
  return skip(`ignoring symlink at ${name} to non-regular file ${JSON.stringify(relative(root, target))}`);
}

const isSelected = (
  path: string,
  { include, exclude }: ApplicationSourceDirectory,
  logger: Logger,
): boolean =>
  !(exclude && matchGlob(exclude, path, '', logger)) && (!include || matchGlob(include, path, '', logger));

/** Reads a text file in UTF-8, or in UTF-16 when it says so with a byte order mark. */
async function readText(path: string): Promise<string> {
  const bytes = await readFile(path);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const text = new TextDecoder().decode(bytes);
  // The YAML parser reports the zero character, which cannot be part of a manifest.
  return isUtf8(bytes) ? text : text.replaceAll('\ufffd', '\0');
}

function readManifestFile(name: string, text: string): JsonObject[] {
  const fail = (problem: string, cause?: unknown): StatusError =>
    new StatusError('FailedPrecondition', problem, { cause });
  const quoted = JSON.stringify(name);
  if (name.endsWith('.json')) {
    let result: ReturnType<typeof parseJsonManifest>;
    try {
      result = parseJsonManifest(text);
    } catch (error) {
      throw fail(`Failed to unmarshal ${quoted}: ${errorMessage(error)}`, error);
    }
    const [object, hasMore] = result;
    if (hasMore) {
      throw fail(`Found multiple objects in ${quoted}. Only single objects are allowed in JSON files.`);
    }
    return object ? [object] : [];
  }
  const { objects, error } = parseManifests(text);
  // A file without a single object may be something else, such as the values of a chart, unless it looks like one.
  const isManifest =
    objects.length > 0 || ['apiVersion:', 'kind:', 'metadata:'].every((key) => text.includes(key));
  if (error && isManifest) throw fail(`Failed to unmarshal ${quoted}: ${error.message}`, error);
  return objects;
}

async function evaluateFile(
  { path, name }: ManifestFile,
  { appPath, root, options, env, logger }: DirectoryRequest,
): Promise<JsonObject[]> {
  const jsonnet: ApplicationSourceJsonnet = options.jsonnet ?? {};
  const libraries: string[] = [];
  for (const library of jsonnet.libs ?? []) libraries.push(await resolveDirectory(root, library, logger));
  const quoted = JSON.stringify(basename(name));
  const [external, topLevel] = [variables(jsonnet.extVars, env), variables(jsonnet.tlas, env)];
  let output: string;
  try {
    output = evaluateJsonnetFile(path, {
      importRoot: root,
      jpath: [appPath, ...libraries],
      extStr: external.texts,
      extCode: external.codes,
      tlaStr: topLevel.texts,
      tlaCode: topLevel.codes,
    });
  } catch (error) {
    throw new StatusError(
      'FailedPrecondition',
      `Failed to evaluate jsonnet ${quoted}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  try {
    return parseJsonnetManifests(output);
  } catch (error) {
    throw new StatusError(
      'FailedPrecondition',
      `Failed to unmarshal generated json ${quoted}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/** The variables that are strings, and those that are code. */
function variables(
  items: readonly JsonnetVar[] | undefined,
  env: Env,
): { texts: Variables; codes: Variables } {
  const [texts, codes] = [new Map<string, string>(), new Map<string, string>()];
  for (const { name, value, code } of items ?? []) {
    // The last one of several with the same name counts, whatever its kind.
    texts.delete(name);
    codes.delete(name);
    (code ? codes : texts).set(name, substitute(value ?? '', env));
  }
  return { texts, codes };
}
