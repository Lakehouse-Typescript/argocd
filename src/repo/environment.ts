/** Variables of the build environment, such as `ARGOCD_APP_NAME`, that sources and plugins can use. */
import type { ApplicationSourcePlugin, ApplicationSourcePluginParameter, Env } from '../api/types.ts';
import { ArgoError } from '../errors.ts';
import { compareStrings, stringifyJson } from '../json/index.ts';
import type { ManifestRequest } from './types.ts';

/** `NAME=value` for each variable, without empty ones. */
export const environmentEntries = (env: Env): string[] =>
  env.filter(({ name, value }) => name || value).map(({ name = '', value = '' }) => `${name}=${value}`);

/** The variables as a record; the last one wins when a name occurs twice. */
export const environmentRecord = (entries: readonly string[]): Record<string, string> =>
  Object.fromEntries(
    entries.map((entry) => {
      const at = entry.indexOf('=');
      return [entry.slice(0, at), entry.slice(at + 1)];
    }),
  );

/** Replaces `$NAME` and `${NAME}` like Go's `os.Expand`: unknown variables become empty, and `$$` is a dollar sign. */
export function substitute(text: string, env: Env): string {
  if (!text.includes('$')) return text;
  const values = new Map(env.map(({ name, value }) => [name, value]));
  const lookUp = (name: string): string => (name === '$' ? '$' : (values.get(name) ?? ''));
  const lastBrace = text.lastIndexOf('}');
  let result = '';
  let position = 0;
  for (;;) {
    const at = text.indexOf('$', position);
    if (at < 0 || at === text.length - 1) return result + text.slice(position);
    result += text.slice(position, at);
    position = at + 1;
    if (text[position] === '{') {
      position++;
      // An opening brace without an end is dropped.
      if (lastBrace < position) continue;
      const end = text.indexOf('}', position);
      result += lookUp(text.slice(position, end));
      position = end + 1;
      continue;
    }
    NAME.lastIndex = position;
    const [name] = NAME.exec(text) ?? [];
    if (name === undefined) result += '$';
    else {
      result += lookUp(name);
      position += name.length;
    }
  }
}

const NAME = /[*#$@!?\-0-9]|[A-Za-z_][A-Za-z0-9_]*/y;

/** The variables for generating manifests from a commit or chart version. */
export function buildEnvironment(
  request: Pick<ManifestRequest, 'appName' | 'namespace' | 'projectName' | 'repo' | 'applicationSource'>,
  revision: string,
): Env {
  const { repo, applicationSource: source } = request;
  return [
    { name: 'ARGOCD_APP_NAME', value: request.appName ?? '' },
    { name: 'ARGOCD_APP_NAMESPACE', value: request.namespace ?? '' },
    { name: 'ARGOCD_APP_PROJECT_NAME', value: request.projectName ?? '' },
    { name: 'ARGOCD_APP_REVISION', value: revision },
    { name: 'ARGOCD_APP_REVISION_SHORT', value: revision.slice(0, 7) },
    { name: 'ARGOCD_APP_REVISION_SHORT_8', value: revision.slice(0, 8) },
    { name: 'ARGOCD_APP_SOURCE_REPO_URL', value: repo.repo ?? '' },
    { name: 'ARGOCD_APP_SOURCE_PATH', value: source.path ?? '' },
    { name: 'ARGOCD_APP_SOURCE_TARGET_REVISION', value: source.targetRevision ?? '' },
  ];
}

/** Adds the variables and parameters that an application sets for its plugin to the build environment. */
export function pluginEnvironment(
  entries: readonly string[],
  plugin: ApplicationSourcePlugin | undefined,
): string[] {
  if (!plugin) return [...entries];
  const env: Env = entries.map((entry) => {
    const at = entry.indexOf('=');
    if (at < 0) throw new ArgoError('INVALID_ARGUMENT', 'failed to parse env vars');
    return { name: entry.slice(0, at), value: entry.slice(at + 1) };
  });
  const own = (plugin.env ?? []).map(
    ({ name = '', value = '' }) => `ARGOCD_ENV_${name}=${substitute(value, env)}`,
  );
  return [...entries, ...own, ...parameterEnvironment(plugin.parameters)];
}

function parameterEnvironment(parameters: readonly ApplicationSourcePluginParameter[] | undefined): string[] {
  const json = parameters ? stringifyJson(parameters.map((item) => ({ name: '', ...item }))) : 'null';
  const env = [`ARGOCD_APP_PARAMETERS=${json}`];
  for (const { name = '', string, map, array } of parameters ?? []) {
    const prefix = `PARAM_${escapeName(name)}`;
    if (string !== undefined) env.push(`${prefix}=${string}`);
    for (const key of Object.keys(map ?? {}).sort(compareStrings))
      env.push(`${prefix}_${escapeName(key)}=${map?.[key] ?? ''}`);
    for (const [index, value] of (array ?? []).entries()) env.push(`${prefix}_${index}=${value}`);
  }
  return env;
}

/** Makes a variable name of a parameter name, one character at a time as in Go. */
const escapeName = (name: string): string =>
  Array.from(name, (char) => {
    const upper = char.toUpperCase();
    return /^[A-Z0-9_]$/.test(upper) ? upper : '_';
  }).join('');
