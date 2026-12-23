/** Runs operations on clusters, repositories and credentials with our database and with that of the original. */
import assert from 'node:assert/strict';
import type {
  Cluster,
  GnuPGPublicKey,
  RepoCreds,
  Repository,
  RepositoryCertificate,
} from '../../src/api/types.ts';
import { normalizeGitUrlAllowInvalid } from '../../src/git/url.ts';
import { compareStrings, isObject, type JsonObject, parseJson, stringifyJson } from '../../src/json/index.ts';
import { annotationsOf, labelsOf, nameOf } from '../../src/kube/types.ts';
import { silentLogger } from '../../src/log.ts';
import type { CertificateSelector } from '../../src/settings/certificates.ts';
import { Database } from '../../src/settings/database.ts';
import { SettingsManager } from '../../src/settings/manager.ts';
import { configMapData, secretData } from '../../src/settings/objects.ts';
import { causeText } from '../../src/settings/status-error.ts';
import { originalAnswers } from '../support/conformance.ts';
import { FakeSource, objectsOf, type World } from './fake-source.ts';
import { compact } from './recorded.ts';

export const ORACLE = '/opt/oracle/bin/oracle-policy';
export const TYPE = 'argocd.argoproj.io/secret-type';

/** One operation, with the names and arguments of the Go oracle. */
export type Step = { readonly Op: string } & Record<string, unknown>;

/** Does with our database what the oracle does with that of the original. */
async function run(database: Database, step: Step): Promise<unknown> {
  const text = (key: string): string => (typeof step[key] === 'string' ? step[key] : '');
  const [url, project, server] = [text('URL'), text('Project'), text('Server')];
  const repositories = step['Write'] ? database.writeRepositories : database.repositories;
  switch (step.Op) {
    case 'listClusters':
      return database
        .listClusters()
        .sort((a, b) => compareStrings(`${a.server}\n${a.name}`, `${b.server}\n${b.name}`));
    case 'getCluster':
      return database.getCluster(server);
    case 'createCluster':
      return database.clusters.create(step['Cluster'] as Cluster);
    case 'updateCluster':
      return database.clusters.update(step['Cluster'] as Cluster);
    case 'deleteCluster':
      return database.clusters.delete(server);
    case 'clusterServersByName':
      return database.getClusterServersByName(text('Name')).sort(compareStrings);
    case 'projectClusters':
      return database.getProjectClusters(project).sort((a, b) => compareStrings(a.server, b.server));
    case 'destinationCluster':
      return database.getDestinationCluster(step['Destination'] as object);
    case 'getRepository':
      return repositories.get(url, project);
    case 'listRepositories':
      if (step['Type'] === 'helm') return database.listHelmRepositories();
      return step['Type'] === 'oci' ? database.listOciRepositories() : repositories.list();
    case 'projectRepositories':
      return repositories.ofProject(project);
    case 'repositoryExists':
      return repositories.exists(url, project);
    case 'createRepository':
      return repositories.create(step['Repository'] as Repository);
    case 'updateRepository':
      return repositories.update(step['Repository'] as Repository);
    case 'deleteRepository':
      return repositories.delete(url, project);
    case 'listCredentials':
      return repositories.listCredentials().sort(compareStrings);
    case 'allCredentials':
      return step['Type'] === 'oci'
        ? database.getAllOciRepositoryCredentials()
        : database.getAllHelmRepositoryCredentials();
    case 'getCredentials':
      return repositories.getCredentials(url);
    case 'createCredentials':
      return repositories.createCredentials(step['Credentials'] as RepoCreds);
    case 'updateCredentials':
      return repositories.updateCredentials(step['Credentials'] as RepoCreds);
    case 'deleteCredentials':
      return repositories.deleteCredentials(url);
    case 'listCertificates':
      return database.certificates.list(selectorOf(step['Selector']));
    case 'createCertificates':
      return database.certificates.create(
        step['Certificates'] as RepositoryCertificate[],
        step['Upsert'] === true,
      );
    case 'removeCertificates':
      return database.certificates.remove(selectorOf(step['Selector']));
    case 'listKeys':
      return keysOf(await database.gpgKeys.list());
    case 'addKey': {
      const { added, skipped } = await database.gpgKeys.add(text('KeyData'));
      return { added: keysOf(added), skipped: skipped.sort() };
    }
    case 'deleteKey':
      return database.gpgKeys.delete(text('Name'));
  }
  throw new Error(`no step ${step.Op}`);
}

const keysOf = (keys: Map<string, GnuPGPublicKey>): Record<string, GnuPGPublicKey> =>
  Object.fromEntries(keys);

function selectorOf(selector: unknown): CertificateSelector {
  const { HostNamePattern, CertType, CertSubType } = (selector ?? {}) as Record<string, string>;
  return compact({
    hostNamePattern: HostNamePattern,
    certType: CertType,
    certSubType: CertSubType,
  }) as CertificateSelector;
}

/** Lists of repositories come in any order from the original, and times are never the same. */
function comparable(value: unknown): unknown {
  const json = compact(parseJson(stringifyJson(value ?? null)));
  const strip = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(strip);
    if (!isObject(item)) return item;
    const { attemptedAt: _, configHash, ...rest } = item;
    const entries = Object.entries(rest).map(([key, child]) => [key, strip(child)] as const);
    return {
      ...Object.fromEntries(entries),
      ...(configHash !== undefined && { configHash: Number(configHash) }),
    };
  };
  const stripped = strip(json);
  if (!Array.isArray(stripped)) return stripped;
  // Go has `null` for some of the empty lists.
  if (stripped.length === 0) return null;
  return stripped.sort((a, b) => compareStrings(JSON.stringify(a), JSON.stringify(b)));
}

/** True when two secrets are for the same thing: the original then takes any of them. */
function hasTwins(source: FakeSource): boolean {
  const keys = [...source.objects.values()]
    .filter((object) => labelsOf(object)[TYPE] !== undefined)
    .map((secret) => {
      const type = labelsOf(secret)[TYPE] ?? '';
      const data = secretData(secret);
      if (type === 'cluster') return `cluster ${data.get('server')?.replace(/\/+$/, '')}`;
      const project = type.startsWith('repository') ? data.get('project') : '';
      return `${type} ${normalizeGitUrlAllowInvalid(data.get('url') ?? '')} ${project}`;
    });
  return new Set(keys).size < keys.length;
}

/** The answers to all steps, or to those before the settings became ambiguous. */
async function answersOf(world: World, steps: readonly Step[]): Promise<JsonObject> {
  const source = new FakeSource(objectsOf(world));
  const settings = await SettingsManager.open(source, { logger: silentLogger });
  try {
    const database = new Database(settings, { serverVersion: '0.0.0' });
    const results: JsonObject[] = [];
    for (const step of steps) {
      if (hasTwins(source)) return { results };
      try {
        results.push({ result: await run(database, step) });
      } catch (error) {
        results.push({ error: causeText(error) });
      }
    }
    if (hasTwins(source)) return { results };
    const all = [...source.objects.values()];
    const secrets = all.filter(({ kind }) => kind === 'Secret');
    return {
      results,
      secrets: Object.fromEntries(
        secrets.map((secret) => [
          nameOf(secret),
          {
            labels: labelsOf(secret),
            annotations: annotationsOf(secret),
            data: Object.fromEntries(secretData(secret)),
          },
        ]),
      ),
      configMaps: Object.fromEntries(
        all
          .filter(({ kind }) => kind === 'ConfigMap')
          .map((object) => [nameOf(object), Object.fromEntries(configMapData(object))]),
      ),
    };
  } finally {
    await settings.close();
  }
}

/**
 * The names in brackets come in any order from the original, one of its messages shows passwords in URLs, and it names
 * the temporary file with a key.
 */
const comparableError = (error: unknown): unknown =>
  typeof error === 'string'
    ? error
        .replace(/\[(.*)\]$/, (_, names: string) => `[${names.split(' ').sort().join(' ')}]`)
        .replace(/:\/\/[^/@"]*@/g, '://')
        .replace(/ \/\S*\/gpg-public-key\d+/, '')
    : error;

/**
 * Runs all steps of all cases and compares every answer, and what is stored in the end. The cases run at the same time
 * in the original, unless they are `serial`: checks of GnuPG keys there change the environment of the whole process.
 */
export async function compareDatabases(
  name: string,
  cases: readonly { readonly World: World; readonly Steps: readonly Step[] }[],
  { serial = false } = {},
): Promise<void> {
  const calls = serial
    ? cases.map((p) => ({ op: 'db', p }))
    : [{ op: 'many', p: { Op: 'db', Items: cases } }];
  const answers = originalAnswers(`settings/${name}`, calls, ORACLE);
  for (const { error } of answers) assert.equal(error, undefined);
  const results = (serial ? answers : (answers[0]?.result ?? [])) as { result: JsonObject }[];
  for (const [index, input] of cases.entries()) {
    const theirs = results[index]?.result ?? {};
    const ours = await answersOf(input.World, input.Steps);
    const context = JSON.stringify(input, undefined, 1);
    for (const [at, step] of input.Steps.slice(0, (ours['results'] as unknown[]).length).entries()) {
      const [our, their] = [ours, theirs].map(({ results }) => (results as JsonObject[])[at]);
      assert.deepEqual(
        { error: comparableError(our?.['error']), result: comparable(our?.['result']) },
        { error: comparableError(their?.['error']), result: comparable(their?.['result']) },
        `${JSON.stringify(step)}\n${context}`,
      );
    }
    if (ours['secrets'] === undefined) continue;
    assert.deepEqual(compact(ours['secrets']), compact(theirs['secrets']), context);
    assert.deepEqual(compact(ours['configMaps']), compact(theirs['configMaps']), context);
  }
}
