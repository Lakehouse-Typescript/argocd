/** Runs the `helm` command. */
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArgoError, type ArgoErrorCode, errorMessage, withContext, wrapError } from '../errors.ts';
import { isMissing } from '../files.ts';
import { redactSecrets, runCommand } from '../git/exec.ts';
import { type ProxySettings, withProxyEnv } from '../git/proxy.ts';
import { tryParseUrl } from '../git/url.ts';
import { quote } from '../gotemplate/strconv.ts';
import { type Logger, silentLogger } from '../log.ts';
import type { HelmCredentials } from './helm-creds.ts';
import { commandLine, rejectOptions } from './tools.ts';

/** Options of {@link HelmCommand.create}. */
export interface HelmCommandOptions {
  /** Working directory: the chart. */
  cwd?: string;
  /** Uses the settings and caches of the user instead of empty ones. */
  isLocal?: boolean;
  proxy?: ProxySettings;
  logger?: Logger;
  signal?: AbortSignal | undefined;
}

/** Options for rendering a chart. */
export interface TemplateOptions {
  /** Release name; Helm chooses one when it is empty. */
  name: string;
  namespace: string;
  kubeVersion: string;
  apiVersions: readonly string[];
  /** Values by path, with types guessed by Helm. */
  set: ReadonlyMap<string, string>;
  /** Values by path that stay strings. */
  setString: ReadonlyMap<string, string>;
  /** Files whose content becomes a value. */
  setFile: ReadonlyMap<string, string>;
  /** Value files; later ones win. */
  valueFiles: readonly string[];
  skipCrds: boolean;
  skipSchemaValidation: boolean;
  skipTests: boolean;
}

interface RunOptions {
  /** Text for standard input. */
  input?: string;
  secrets?: readonly string[];
  errorCode?: ArgoErrorCode;
}

/** The `helm` command with its own settings, credentials and caches, which `close` deletes. */
export class HelmCommand {
  readonly #home: string;
  readonly #options: HelmCommandOptions;
  #files = 0;

  private constructor(home: string, options: HelmCommandOptions) {
    this.#home = home;
    this.#options = options;
  }

  /** Creates the directory for the settings. */
  static async create(options: HelmCommandOptions = {}): Promise<HelmCommand> {
    return new HelmCommand(await mkdtemp(join(tmpdir(), 'helm')), options);
  }

  async #run(args: readonly string[], options: RunOptions = {}): Promise<string> {
    const { cwd, isLocal, proxy, logger = silentLogger, signal } = this.#options;
    const redactKnown = redactSecrets(options.secrets ?? []);
    const homes = {
      XDG_CACHE_HOME: join(this.#home, 'cache'),
      XDG_CONFIG_HOME: join(this.#home, 'config'),
      XDG_DATA_HOME: join(this.#home, 'data'),
      HELM_CONFIG_HOME: join(this.#home, 'config'),
    };
    try {
      return await runCommand('helm', args, {
        ...(cwd === undefined ? {} : { cwd }),
        ...(options.input === undefined ? {} : { input: options.input }),
        env: withProxyEnv({ ...process.env, ...(isLocal ? {} : homes) }, proxy ?? {}),
        redact: (text) => redactKnown(text).replace(/(--username|--password) [^ ]*/g, '$1 ******'),
        errorCode: options.errorCode ?? 'MANIFEST_GENERATION_FAILED',
        logger,
        signal,
      });
    } catch (error) {
      throw wrapError('failed running helm', error);
    }
  }

  async #tlsArguments(credentials: HelmCredentials, insecureFlag: string): Promise<string[]> {
    const args: string[] = [];
    if (credentials.caFile) args.push('--ca-file', credentials.caFile);
    if (credentials.cert) args.push('--cert-file', await this.writeFile(credentials.cert));
    if (credentials.key) args.push('--key-file', await this.writeFile(credentials.key));
    if (credentials.insecure) args.push(insecureFlag);
    return args;
  }

  /** Writes a private file for Helm, which may read it again later, and returns its path. `close` deletes it. */
  async writeFile(content: string): Promise<string> {
    const file = join(this.#home, `file-${this.#files++}`);
    await writeFile(file, content, { mode: 0o600 });
    return file;
  }

  /** Logs in at the registry of a repository. */
  async login(repo: string, credentials: HelmCredentials, plainHttp: boolean): Promise<void> {
    const { username, password } = credentials;
    const args = ['registry', 'login', registryOf(repo)];
    if (plainHttp) args.push('--plain-http');
    if (username) args.push('--username', username);
    if (password) args.push('--password-stdin');
    args.push(...(await this.#tlsArguments(credentials, '--insecure')));
    const options = { secrets: [password], errorCode: 'UNAUTHENTICATED' } as const;
    await withContext(
      'failed to login to registry',
      this.#run(args, password ? { ...options, input: password } : options),
    );
  }

  /** Forgets the credentials of a registry. */
  async logout(repo: string): Promise<void> {
    await withContext('failed to logout from registry', this.#run(['registry', 'logout', registryOf(repo)]));
  }

  /** Adds a chart repository. */
  async addRepository(
    name: string,
    url: string,
    credentials: HelmCredentials,
    passCredentials: boolean,
  ): Promise<void> {
    rejectOptions([name, url], 'helm repository');
    const args = [
      'repo',
      'add',
      ...loginArguments(credentials),
      ...(await this.#tlsArguments(credentials, '--insecure-skip-tls-verify')),
      ...(passCredentials ? ['--pass-credentials'] : []),
      name,
      url,
    ];
    await withContext('failed to add repository', this.#download(args, credentials));
  }

  /** Downloads a packaged chart from a chart repository into a directory. */
  async fetchChart(
    repo: string,
    chart: string,
    version: string,
    destination: string,
    credentials: HelmCredentials,
    passCredentials: boolean,
  ): Promise<void> {
    rejectOptions([chart], 'helm chart');
    const args = [
      'pull',
      '--destination',
      destination,
      ...(version ? ['--version', version] : []),
      ...loginArguments(credentials),
      '--repo',
      repo,
      chart,
      ...(await this.#tlsArguments(credentials, '--insecure-skip-tls-verify')),
      ...(passCredentials ? ['--pass-credentials'] : []),
    ];
    await withContext('failed to fetch chart', this.#download(args, credentials));
  }

  /** Downloads a packaged chart from a registry into a directory. */
  async pullChart(
    repo: string,
    chart: string,
    version: string,
    destination: string,
    credentials: HelmCredentials,
    plainHttp: boolean,
  ): Promise<void> {
    const args = [
      'pull',
      `oci://${repo}/${chart}`,
      '--version',
      version,
      '--destination',
      destination,
      ...(await this.#tlsArguments(credentials, '--insecure-skip-tls-verify')),
      ...(plainHttp ? ['--plain-http'] : []),
    ];
    await withContext('failed to pull OCI chart', this.#download(args, credentials));
  }

  #download(args: readonly string[], { password }: HelmCredentials): Promise<string> {
    return this.#run(args, { secrets: [password], errorCode: 'UNAVAILABLE' });
  }

  /** Downloads the dependencies of the chart in the working directory. */
  async buildDependencies(insecure: boolean, plainHttp: boolean): Promise<void> {
    const args = [
      'dependency',
      'build',
      ...(insecure ? ['--insecure-skip-tls-verify'] : []),
      ...(plainHttp ? ['--plain-http'] : []),
    ];
    await withContext('failed to build dependencies', this.#run(args));
  }

  /** The content of `values.yaml` of the chart in the working directory. */
  showValues(): Promise<string> {
    return withContext('failed to inspect values', this.#run(['show', 'values', '.']));
  }

  /** Renders the chart in the working directory. */
  async template(options: TemplateOptions): Promise<string> {
    if (options.name !== '') validateReleaseName(options.name);
    const lockFile = join(this.#options.cwd ?? '.', 'Chart.lock');
    // Rendering writes a lock file with which `helm dependency build` then does not work.
    const hadLockFile = await exists(lockFile);
    try {
      return await this.#run(templateArguments(options));
    } catch (error) {
      const code = error instanceof ArgoError ? error.code : 'MANIFEST_GENERATION_FAILED';
      const message = errorMessage(error).replace(/(--api-versions [^ ]+ )+/g, '<api versions removed> ');
      throw new ArgoError(code, message, { cause: error });
    } finally {
      if (!hadLockFile) await rm(lockFile, { force: true });
    }
  }

  /** Deletes the settings and caches. */
  async close(): Promise<void> {
    await rm(this.#home, { recursive: true, force: true });
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

const loginArguments = ({ username, password }: HelmCredentials): string[] => [
  ...(username ? ['--username', username] : []),
  ...(password ? ['--password', password] : []),
];

/** `helm registry login` takes the host instead of the URL. */
function registryOf(repo: string): string {
  const url = tryParseUrl(repo.includes('//') ? repo : `//${repo}`);
  if (!url) throw new ArgoError('INVALID_ARGUMENT', `failed to parse registry URL: ${quote(repo)}`);
  rejectOptions([url.host], 'registry');
  return url.host;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw wrapError('failed to clean up chart lock file: failed to check lock file status', error);
  }
}

/** The arguments of `helm template` for the chart in the working directory. */
function templateArguments(options: TemplateOptions): string[] {
  const args = ['template'];
  if (options.name !== '') args.push(options.name);
  args.push('.');
  if (options.namespace) args.push('--namespace', options.namespace);
  if (options.kubeVersion) args.push('--kube-version', options.kubeVersion);
  for (const [flag, values] of [
    ['--set', options.set],
    ['--set-string', options.setString],
    ['--set-file', options.setFile],
  ] as const) {
    for (const [key, value] of values) args.push(flag, `${key}=${escapeSetValue(value)}`);
  }
  for (const file of options.valueFiles) args.push('--values', file);
  for (const version of options.apiVersions) args.push('--api-versions', version);
  if (!options.skipCrds) args.push('--include-crds');
  if (options.skipSchemaValidation) args.push('--skip-schema-validation');
  if (options.skipTests) args.push('--skip-tests');
  return args;
}

/** The command line of {@link HelmCommand.template} for users. */
export const templateCommandLine = (options: TemplateOptions): string =>
  commandLine('helm', templateArguments(options));

/** Commas separate values for Helm, except in lists such as `{a,b}`. */
export const escapeSetValue = (value: string): string =>
  value.startsWith('{') && value.endsWith('}') ? value : value.replace(/(?<!\\),/g, '\\,');

const MAX_RELEASE_NAME_LENGTH = 53;
const RELEASE_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/** Throws when a text cannot be the name of a release. The name must not look like an option or a template. */
export function validateReleaseName(name: string): void {
  if (name === '') throw new ArgoError('INVALID_ARGUMENT', 'helm release name is empty');
  const fail = (rule: string): ArgoError =>
    new ArgoError('INVALID_ARGUMENT', `invalid helm release name ${quote(name)}: must ${rule}`);
  if (Buffer.byteLength(name) > MAX_RELEASE_NAME_LENGTH) {
    throw fail(`be no more than ${MAX_RELEASE_NAME_LENGTH} characters`);
  }
  if (!RELEASE_NAME.test(name)) {
    throw fail(
      "consist of lower case alphanumeric characters, '-' or '.', and must start and end with an alphanumeric character",
    );
  }
}

/** What `helm version --short` prints. */
export async function helmVersionText(logger: Logger = silentLogger): Promise<string> {
  try {
    return (await runCommand('helm', ['version', '--short'], { logger })).trim();
  } catch (error) {
    throw wrapError('could not get helm version', error);
  }
}
