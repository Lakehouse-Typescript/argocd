/** Everything around the hydrator, made up from JSON, so that the original can be put into the same world. */
import type {
  Application,
  AppProject,
  Repository,
  RevisionMetadata,
  SourceHydrator,
  SourceIntegrityCheckResult,
} from '../../src/api/types.ts';
import { drySourceOf, qualifiedName } from '../../src/application/index.ts';
import type { CommitHydratedManifestsRequest } from '../../src/commit/types.ts';
import { ArgoError } from '../../src/errors.ts';
import { Hydrator, type HydratorOptions } from '../../src/hydrator/index.ts';
import { isHydrated } from '../../src/hydrator/ports.ts';
import { isObject, parseJson, stringifyJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';

/** A value, or the message of an error. */
export type OrError<T> = T | { error: string };

/** What the application's manifests are at the commit that a branch leads to. */
export interface Rendering {
  objects: KubernetesObject[];
  revision: string;
  commands?: string[];
  sourceIntegrityResult?: SourceIntegrityCheckResult;
}

/** The input of the oracle's `hydrator` call. Applications are found by their qualified name. */
export interface World {
  apps: Application[];
  projects: Record<string, OrError<AppProject>>;
  revisions: Record<string, OrError<{ hasChanges: boolean; revision: string }>>;
  manifests: Record<string, OrError<Rendering>>;
  metadata: OrError<RevisionMetadata>;
  readRepo: OrError<Repository>;
  writeRepo: OrError<Repository> | null;
  settings: {
    trackingMethod: string;
    commitTemplate: OrError<string>;
    readmeTemplate: OrError<string>;
    authorName: OrError<string>;
    authorEmail: OrError<string>;
  };
  commit: OrError<string>;
}

/** Something the hydrator did: a name and its parameters. */
export type Event = readonly [string, ...unknown[]];

function get<T>(value: OrError<T> | undefined): T {
  if (value === undefined) throw new Error('the world is incomplete');
  if (isObject(value) && typeof value.error === 'string') throw new ArgoError('INTERNAL', value.error);
  return value as T;
}

const MINUTE_MS = 60_000;

/** A copy with times in place of texts such as `@3`, which stands for three minutes ago. */
export const toAbsolute = <T>(value: T): T =>
  parseJson(
    stringifyJson(value).replace(/"@(\d+)"/g, (_, minutes: string) => {
      const time = new Date(Date.now() - Number(minutes) * MINUTE_MS).toISOString();
      return `"${time.replace(/\.\d+/, '')}"`;
    }),
  ) as T;

const toRelative = (json: string): string =>
  json.replace(/"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)"/g, (text, time: string) => {
    const ago = Date.now() - Date.parse(time);
    return ago > 60 * MINUTE_MS ? text : `"@${Math.round(ago / MINUTE_MS)}"`;
  });

/** Creates a hydrator in a world. All that it does is added to `events`. */
export function hydratorIn(
  world: World,
  options: Partial<HydratorOptions> = {},
): { hydrator: Hydrator; events: Event[]; reasons: unknown[]; world: World } {
  const { apps, projects, revisions, manifests, metadata, readRepo, writeRepo, settings, commit } =
    toAbsolute(world);
  const events: Event[] = [];
  const reasons: unknown[] = [];
  const add = (...event: Event): void => {
    events.push(event);
  };
  const onLog = (_: string, fields?: Record<string, unknown>): void => {
    if (fields?.['reason'] !== undefined) reasons.push(fields['reason']);
  };
  const logger = { debug: onLog, info: onLog, warn: onLog, error: onLog, with: () => logger };
  const hydrator = new Hydrator({
    applications: () => apps,
    projects: { getProject: ({ spec }) => get(projects[spec.project ?? '']) },
    manifests: {
      async checkRevisions({ application, sources, revisions: [revision], noRevisionCache }) {
        add('checkRevisions', qualifiedName(application), sources[0], revision, noRevisionCache);
        const check = get(revisions[qualifiedName(application)]);
        return { revisions: [check.revision], haveChanges: check.hasChanges };
      },
      async load({ application, sources, revisions: [revision] }) {
        add('load', qualifiedName(application), sources[0], revision);
        const { objects, ...response } = get(manifests[qualifiedName(application)]);
        return {
          objects: objects,
          responses: [response],
        };
      },
    },
    repositories: {
      async getRepository(url, project) {
        add('getRepository', url, project);
        return get(readRepo);
      },
      async getWriteRepository(url, project) {
        add('getWriteRepository', url, project);
        return writeRepo ? get(writeRepo) : undefined;
      },
    },
    settings: {
      getTrackingMethod: () => settings.trackingMethod,
      getSourceHydratorCommitMessageTemplate: () => get(settings.commitTemplate),
      getHydratorReadmeTemplate: () => get(settings.readmeTemplate),
      getCommitAuthorName: () => get(settings.authorName),
      getCommitAuthorEmail: () => get(settings.authorEmail),
    },
    repoService: {
      async getRevisionMetadata({ repo, revision }) {
        add('getRevisionMetadata', repo, revision);
        return get(metadata);
      },
    },
    commitService: {
      async commitHydratedManifests(request) {
        add('commit', request);
        return { hydratedSha: get(commit) };
      },
    },
    writer: {
      async saveStatus(application, { sourceHydrator }) {
        add('save', qualifiedName(application), sourceHydrator);
      },
      async consumeRequest(application) {
        add('consumeRequest', qualifiedName(application));
      },
      async patch(application) {
        add('refresh', qualifiedName(application));
        return application;
      },
    },
    refreshTimeoutMs: 5 * MINUTE_MS,
    logger,
    ...options,
  });
  return { hydrator, events, reasons, world: { ...world, apps } };
}

/** The key of the group that an application belongs to. */
export async function keyOf(application: Application): Promise<string> {
  const world = newWorld([{ ...application, status: {} }]);
  const key = await hydratorIn(world).hydrator.evaluate(world.apps[0] ?? application);
  if (key === undefined) throw new Error('the application has no hydrator');
  return key;
}

/** Leaves out empty values, which are the same as missing ones in the messages of the original. */
function withoutEmptyValues(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEmptyValues);
  if (!isObject(value)) return value;
  const entries = Object.entries(value).map(([key, item]) => [key, withoutEmptyValues(item)] as const);
  return Object.fromEntries(
    entries.filter(
      ([, item]) =>
        (item && Object.keys(item as object).length !== 0) || item === true || typeof item === 'number',
    ),
  );
}

const byText = (a: unknown, b: unknown): number => (stringifyJson(a) < stringifyJson(b) ? -1 : 1);

/**
 * Brings events into a form that does not depend on the time, nor on the order of things that happen at the same time:
 * events of the same kind that follow each other, and the paths in a commit.
 */
export function comparable(events: readonly Event[]): unknown[] {
  const plain = parseJson(toRelative(stringifyJson(events))) as [string, ...unknown[]][];
  const phases: [string, unknown[]][] = [];
  for (const [name, ...values] of plain) {
    for (const value of values) {
      const request = name === 'commit' && isObject(value) ? (value as CommitHydratedManifestsRequest) : {};
      request.paths?.sort((a, b) => ((a.path ?? '') < (b.path ?? '') ? -1 : 1));
    }
    const phase = phases.find(([known]) => known === phaseOf(name, values));
    const event = withoutEmptyValues([name, ...values]);
    if (phase) phase[1].push(event);
    else phases.push([phaseOf(name, values), [event]]);
  }
  return phases.map(([name, group]) => (name === 'load' || name === 'mark' ? group.sort(byText) : group));
}

/** The end of a hydration is stored for several applications at once, each with its own order of events. */
function phaseOf(name: string, [application, status]: unknown[]): string {
  if (name === 'load') return 'load';
  const isMark = stringifyJson(status ?? null).includes('"phase":"Hydrating"');
  if (name === 'save' && isMark) return 'mark';
  return ['save', 'consumeRequest', 'refresh'].includes(name) ? `end of ${String(application)}` : name;
}

// ---------------------------------------------------------------------------------------------------------------
// Things to put into a world

export const REPO_URL = 'https://example.com/repo';

export const newProject = (changes: Partial<AppProject['spec']> = {}): AppProject => ({
  metadata: { name: 'test-project' },
  spec: { sourceRepos: [REPO_URL], ...changes },
});

export const newHydrator = (path = 'test-app'): SourceHydrator => ({
  drySource: { repoURL: REPO_URL, targetRevision: 'main', path: 'base/app' },
  syncSource: { targetBranch: 'hydrated', path },
  hydrateTo: { targetBranch: 'hydrated-next' },
});

export function newApplication(name = 'test-app', changes: Partial<Application> = {}): Application {
  return {
    metadata: { name, namespace: 'default' },
    spec: {
      project: 'test-project',
      destination: { server: 'https://kubernetes.default.svc', namespace: 'default' },
      sourceHydrator: newHydrator(name),
    },
    status: {},
    ...changes,
  };
}

/** A world in which every hydration works. */
export function newWorld(apps: Application[], changes: Partial<World> = {}): World {
  const each = <T>(value: (application: Application) => T): Record<string, T> =>
    Object.fromEntries(apps.map((application) => [qualifiedName(application), value(application)]));
  return {
    apps,
    projects: { 'test-project': newProject() },
    revisions: each(() => ({ hasChanges: true, revision: 'new-sha' })),
    manifests: each((application) => ({
      objects: [{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: application.metadata.name ?? '' } }],
      revision: 'abc123',
      commands: [
        `render ${isHydrated(application) ? drySourceOf(application.spec.sourceHydrator).path : ''}`,
      ],
    })),
    metadata: {
      author: 'Jane Doe <jane@example.com>',
      date: '2025-06-01T12:34:56Z',
      message: 'Change it\n\nbody',
    },
    readRepo: { repo: REPO_URL, username: 'read' },
    writeRepo: { repo: REPO_URL, username: 'write' },
    settings: {
      trackingMethod: 'annotation',
      commitTemplate: '{{ .metadata.drySha }}: {{ .metadata.subject }}',
      readmeTemplate: 'readme template',
      authorName: '',
      authorEmail: '',
    },
    commit: 'def456',
    ...changes,
  };
}
