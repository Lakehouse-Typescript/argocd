/** Renders Helm charts for applications. */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepoCreds, Repository } from '../api/types.ts';
import { ArgoError, errorMessage, withContext, wrapError } from '../errors.ts';
import { fileErrorText, statIfExists } from '../files.ts';
import { type CredentialContext, proxyOf } from '../git/creds.ts';
import { tryParseUrl } from '../git/url.ts';
import { getArray, getString, isObject, type JsonObject } from '../json/index.ts';
import { KeyedMutex } from '../locks.ts';
import { isSourcePermitted } from '../project/permissions.ts';
import { StatusError } from '../settings/status-error.ts';
import { parseKubernetesYaml } from '../yaml/index.ts';
import { substitute } from './environment.ts';
import {
  HelmCommand,
  type TemplateOptions,
  templateCommandLine,
  validateReleaseName,
} from './helm-command.ts';
import { helmCredentials } from './helm-creds.ts';
import { resolveFile, resolveValueFiles, type ValueFileContext } from './helm-values.ts';
import { readManifests } from './manifests.ts';
import { apiVersionsOf, inlineValues, kubeVersionOf, namespaceOf, plainKubeVersion } from './source.ts';
import type { ManifestRequest } from './types.ts';

/** Exists next to a chart whose dependencies were downloaded. */
const DEPENDENCIES_MARKER = '.argocd-helm-dep-up';
const VALUES_PLACEHOLDER = '<temp file with values from source.helm.values/valuesObject>';

/** Where a chart is, and what is needed to render it. */
export interface ChartContext extends ValueFileContext {
  credentials: CredentialContext;
  /** Uses the settings of the user who runs the command, for rendering local files. */
  isLocal?: boolean;
  signal?: AbortSignal | undefined;
}

/** A rendered chart. */
export interface ChartResult {
  objects: JsonObject[];
  /** The command for users to repeat. */
  command: string;
}

/** Only Helm 3 and newer are supported; the version makes no difference any more. */
export function checkHelmVersion(version: string | undefined): void {
  if (version && version !== 'v3' && version !== 'v4') {
    const problem = `failed to create new helm command: helm version '${version}' is not supported`;
    throw new ArgoError('INVALID_ARGUMENT', `error initializing helm app object: ${problem}`);
  }
}

/** Renders the chart of a request, after downloading its dependencies when they are missing. */
export async function renderChart(request: ManifestRequest, context: ChartContext): Promise<ChartResult> {
  const { appPath, logger, isLocal = false, signal } = context;
  const { repo, applicationSource: source } = request;
  const options = await templateOptions(request, context);
  const dependencies = await withContext(
    'error getting helm repos',
    dependencyRepositories(appPath, request.repos ?? [], request.helmRepoCreds ?? []),
  );
  checkHelmVersion(source.helm?.version);
  const helm = await HelmCommand.create({ cwd: appPath, isLocal, proxy: proxyOf(repo), logger, signal });
  try {
    const values = source.helm ? inlineValues(source.helm) : '';
    const valuesFile = values === '' ? undefined : await helm.writeFile(values);
    if (valuesFile !== undefined) options.valueFiles.push(valuesFile);
    const render = (): Promise<string> =>
      withContext('failed to execute helm template command', helm.template(options));
    let output: string;
    try {
      output = await render();
    } catch (error) {
      if (!isMissingDependency(error)) throw error;
      await buildDependencies(helm, dependencies, request, context);
      output = await render();
    }
    const command = templateCommandLine(options);
    return {
      objects: readManifests(output),
      command: redactPaths(command, valuesFile, context),
    };
  } finally {
    await helm.close();
  }
}

/** The random paths of the server mean nothing to users, and they must not know them. */
function redactPaths(command: string, valuesFile: string | undefined, context: ChartContext): string {
  const text = valuesFile === undefined ? command : command.replaceAll(valuesFile, VALUES_PLACEHOLDER);
  return context.repositories?.redact(text) ?? text;
}

async function templateOptions(
  request: ManifestRequest,
  context: ChartContext,
): Promise<TemplateOptions & { valueFiles: string[] }> {
  const { applicationSource: source } = request;
  const helm = source.helm ?? {};
  const kubeVersion = plainKubeVersion(kubeVersionOf(source, request.kubeVersion));
  const appName = request.appName ?? '';
  // Only the name counts for the release, without the namespace in front of it.
  let name = appName.slice(appName.indexOf('_') + 1);
  if (helm.releaseName) {
    name = helm.releaseName;
    try {
      validateReleaseName(name);
    } catch (error) {
      throw wrapError('invalid spec.source.helm.releaseName', error);
    }
  }
  const valueFiles = await withContext('error resolving helm value files', resolveValueFiles(helm, context));
  const [set, setString] = [new Map<string, string>(), new Map<string, string>()];
  for (const { name: path = '', value = '', forceString } of helm.parameters ?? []) {
    (forceString ? setString : set).set(path, substitute(value, context.env));
  }
  const setFile = new Map<string, string>();
  for (const { name: path = '', path: file = '' } of helm.fileParameters ?? []) {
    setFile.set(
      path,
      (await withContext('error resolving helm value file path', resolveFile(file, context))).path,
    );
  }
  return {
    name,
    namespace: namespaceOf(source, request.namespace),
    kubeVersion,
    apiVersions: apiVersionsOf(source, request.apiVersions),
    set,
    setString,
    setFile,
    valueFiles,
    skipCrds: helm.skipCrds === true,
    skipSchemaValidation: helm.skipSchemaValidation === true,
    skipTests: helm.skipTests === true,
  };
}

const isMissingDependency = (error: unknown): boolean =>
  /found in requirements\.yaml, but missing in charts|found in Chart\.yaml, but missing in charts\/ directory/.test(
    errorMessage(error),
  );

/** Several requests for the same commit may need the same chart at the same time. */
const dependencyBuilds = new KeyedMutex();

/** Downloads the dependencies of a chart, unless that was already done for the same checkout. */
async function buildDependencies(
  helm: HelmCommand,
  dependencies: readonly Repository[],
  request: ManifestRequest,
  context: ChartContext,
): Promise<void> {
  const { appPath, signal } = context;
  const marker = join(appPath, DEPENDENCIES_MARKER);
  await dependencyBuilds.run(
    appPath,
    async () => {
      if (await statIfExists(marker)) return;
      try {
        await withContext(
          'error building helm chart dependencies',
          downloadDependencies(helm, dependencies, request, context),
        );
      } catch (error) {
        throw notPermitted(error, dependencies, request) ?? error;
      }
      await writeFile(marker, 'marker');
    },
    signal,
  );
}

async function downloadDependencies(
  helm: HelmCommand,
  dependencies: readonly Repository[],
  request: ManifestRequest,
  { credentials: context, isLocal, signal }: ChartContext,
): Promise<void> {
  const loggedIn: string[] = [];
  try {
    for (const dependency of dependencies) {
      const { repo: url = '', name = '' } = dependency;
      const credentials = await helmCredentials(dependency, context, signal);
      if (!isOciRegistry(dependency)) {
        const passCredentials = request.applicationSource.helm?.passCredentials === true;
        await withContext(
          `failed to add helm repository ${url}`,
          helm.addRepository(name, url, credentials, passCredentials),
        );
      } else if (credentials.username !== '' && credentials.password !== '') {
        const plainHttp = dependency.insecureOCIForceHttp === true;
        // The settings of the user must not keep our credentials.
        if (isLocal) loggedIn.push(url);
        await withContext(`failed to login to registry ${url}`, helm.login(url, credentials, plainHttp));
      }
    }
    // Helm knows only one setting for all dependencies.
    const plainHttp = dependencies.some((dependency) => dependency.insecureOCIForceHttp);
    await withContext(
      'failed to build helm dependencies',
      helm.buildDependencies(request.repo.insecure === true, plainHttp),
    );
  } finally {
    for (const url of loggedIn) await helm.logout(url);
  }
}

const isOciRegistry = ({ enableOCI, type }: Repository): boolean => enableOCI === true || type === 'oci';

/** A better error when Helm cannot reach a repository that the project does not allow. */
function notPermitted(
  error: unknown,
  dependencies: readonly Repository[],
  request: ManifestRequest,
): ArgoError | undefined {
  const message = errorMessage(error);
  const isDownload =
    message.includes('is not a valid chart repository or cannot be reached') ||
    message.includes('could not download');
  if (!isDownload) return undefined;
  const project = { metadata: {}, spec: { sourceRepos: request.projectSourceRepos ?? [] } };
  const urls = dependencies.map(({ repo = '' }) => repo);
  const forbidden = urls.filter((repoURL) => !isSourcePermitted(project, { repoURL }));
  if (forbidden.length === 0) return undefined;
  return new StatusError(
    'PermissionDenied',
    `helm repos ${forbidden.join(', ')} are not permitted in project '${request.projectName ?? ''}'`,
  );
}

/** The repositories that a chart gets its dependencies from, with the credentials that are known for them. */
export async function dependencyRepositories(
  appPath: string,
  repositories: readonly Repository[],
  credentials: readonly RepoCreds[],
): Promise<Repository[]> {
  const byName = new Map(repositories.map((repo) => [repo.name || undefined, repo]));
  const byUrl = new Map(repositories.map((repo) => [(repo.repo ?? '').replace(/^oci:\/\//, ''), repo]));
  const wanted = await withContext('error retrieving helm dependency repos', readDependencies(appPath));
  return wanted.map(
    (dependency) =>
      byUrl.get(dependency.repo) ??
      byName.get(dependency.name) ??
      withCredentials(dependency, repositories, credentials),
  );
}

interface Dependency {
  repo: string;
  name: string;
  enableOCI: boolean;
}

/** The repositories in `Chart.yaml`. Those with names must be known already. */
async function readDependencies(appPath: string): Promise<Dependency[]> {
  const path = join(appPath, 'Chart.yaml');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new ArgoError('NOT_FOUND', `error reading helm chart from ${path}: ${fileErrorText(error)}`);
  }
  const chart = await withContext(
    'error unmarshalling the helm chart while getting helm dependency repos',
    (async () => parseKubernetesYaml(text))(),
  );
  const found: Dependency[] = [];
  for (const dependency of (isObject(chart) && getArray(chart, 'dependencies')) || []) {
    const url = (isObject(dependency) && getString(dependency, 'repository')) || '';
    const [, name] = /^(?:@|alias:)(.*)$/s.exec(url) ?? [];
    const scheme = tryParseUrl(url)?.scheme;
    if (name !== undefined) found.push({ repo: '', name, enableOCI: false });
    else if (scheme === 'https' || scheme === 'oci') {
      const repo = url.replace(/^oci:\/\//, '');
      found.push({ repo, name: url.replaceAll('/', '-'), enableOCI: scheme === 'oci' });
    }
  }
  return found;
}

function withCredentials(
  dependency: Dependency,
  repositories: readonly Repository[],
  credentials: readonly RepoCreds[],
): Repository {
  const template = credentials.find((entry) => appliesTo(entry, dependency.repo));
  if (template) {
    return {
      ...dependency,
      enableOCI: template.type === 'oci' || template.enableOCI === true,
      ...pick(template, ['username', 'password', 'tlsClientCertData', 'tlsClientCertKey']),
      ...pick(template, ['useAzureWorkloadIdentity', 'insecureOCIForceHttp']),
    };
  }
  if (!dependency.enableOCI) return dependency;
  // Charts of the same registry often share the credentials (argo-cd#14636).
  const related = repositories.find((repo) => isRelated(repo, dependency.repo));
  if (!related) return dependency;
  return {
    ...dependency,
    ...pick(related, ['username', 'password', 'useAzureWorkloadIdentity', 'insecureOCIForceHttp']),
  };
}

/** The given properties of an object, as far as they are set. */
function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Partial<Pick<T, K>> {
  const isSet = (key: K): boolean => source[key] !== undefined;
  return Object.fromEntries(keys.filter(isSet).map((key) => [key, source[key]])) as Partial<Pick<T, K>>;
}

const appliesTo = ({ url = '', type }: RepoCreds, repo: string): boolean =>
  type === 'oci' ? isPrefix(url, `oci://${repo}`) : isPrefix(url, repo);

function isRelated({ repo = '', enableOCI, type }: Repository, wanted: string): boolean {
  if (type !== 'oci' && !enableOCI) return false;
  const url = type === 'oci' ? repo.replace(/^oci:\/\//, '') : repo;
  return isPrefix(url, wanted) || isPrefix(wanted, url);
}

/**
 * True when a URL starts with another one. Different from the original, a host name must be complete: credentials
 * for `registry.example` are not sent to `registry.example.org`.
 */
function isPrefix(prefix: string, url: string): boolean {
  if (!url.startsWith(prefix)) return false;
  const isHostOnly = prefix !== '' && !/^(?:[a-z]+:\/\/)?[^/]*\//.test(prefix);
  return !isHostOnly || /^(?:$|[/:])/.test(url.slice(prefix.length));
}
