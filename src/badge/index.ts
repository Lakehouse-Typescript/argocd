/** Status badges of applications, for web pages outside of Argo CD. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Application } from '../api/types.ts';
import type { ResourceStore } from '../application/store.ts';
import { filterByProjects, isNamespaceEnabled } from '../project/index.ts';
import { parseQuery, rawQuery } from '../rpc/url.ts';
import type { SettingsManager } from '../settings/index.ts';
import { type BadgeContent, type BadgePart, COLORS, drawBadge } from './svg.ts';

/** Where a badge finds applications. */
export interface BadgeOptions {
  readonly settings: Pick<SettingsManager, 'getSettings'>;
  readonly applications: Pick<ResourceStore<Application>, 'get' | 'values'>;
  /** Namespace of Argo CD. */
  readonly namespace: string;
  /** Patterns of the other namespaces that may have applications. */
  readonly applicationNamespaces: readonly string[];
}

const HEALTH_COLORS: ReadonlyMap<string, string> = new Map([
  ['Degraded', COLORS.red],
  ['Healthy', COLORS.green],
  ['Missing', COLORS.purple],
  ['Progressing', COLORS.blue],
  ['Suspended', COLORS.grey],
  ['Unknown', COLORS.purple],
]);

const SYNC_COLORS: ReadonlyMap<string, string> = new Map([
  ['Synced', COLORS.green],
  ['OutOfSync', COLORS.orange],
  ['Unknown', COLORS.purple],
]);

/** What a badge says about one application or all of a project. */
interface Status {
  readonly health: string;
  readonly sync: string;
  readonly revision?: string;
  readonly name?: string;
}

const UNKNOWN: Status = { health: 'Unknown', sync: 'Unknown' };

const LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const isLabel = (name: string): boolean => name.length <= 63 && LABEL.test(name);
const isApplicationName = (name: string): boolean =>
  name.length <= 253 && name.split('.').every((part) => LABEL.test(part));

type Query = ReadonlyMap<string, readonly string[]>;

/** The answer to a query: a badge, or `undefined` for names that cannot exist. */
export function badgeFor(query: Query, options: BadgeOptions): string | undefined {
  // Without the setting, nobody can find out whether an application exists.
  if (!isEnabled(options)) return drawBadge(partsOf(UNKNOWN));
  const first = (name: string): string | undefined => query.get(name)?.[0];
  const isTrue = (name: string): boolean => first(name)?.toLowerCase() === 'true';

  const namespace = first('namespace');
  if (namespace !== undefined && !isLabel(namespace)) return undefined;
  const isAllowed =
    namespace === undefined ||
    isNamespaceEnabled(namespace, options.namespace, options.applicationNamespaces);
  const where = { ...options, namespace: namespace ?? options.namespace };

  let status: Status | undefined = isAllowed ? UNKNOWN : undefined;
  const name = first('name');
  if (status !== undefined && name !== undefined) {
    if (!isApplicationName(name)) return undefined;
    status = statusOfApplication(name, where);
  }
  const projects = query.get('project');
  if (status !== undefined && projects !== undefined) {
    if (projects.some((project) => project !== '' && !isLabel(project.toLowerCase()))) return undefined;
    status = withProjects(status, projects, where);
  }

  const width = first('width');
  const pixels = width !== undefined && /^[+-]?\d+$/.test(width) ? Number(width) : undefined;
  const { revision = '', name: title } = status ?? {};
  return drawBadge({
    ...partsOf(status),
    ...(isTrue('revision') && {
      revision: isTrue('keepFullRevision') ? revision : revision.slice(0, 7),
    }),
    ...(isTrue('showAppName') && title !== undefined && { title }),
    ...(Number.isSafeInteger(pixels) && pixels !== undefined && { width: pixels }),
  });
}

function isEnabled({ settings }: BadgeOptions): boolean {
  try {
    return settings.getSettings().statusBadgeEnabled;
  } catch {
    return false; // The settings are broken, which others report.
  }
}

function partsOf(status: Status | undefined): Pick<BadgeContent, 'left' | 'right'> {
  const part = (text: string, colors: ReadonlyMap<string, string>): BadgePart => ({
    text,
    color: colors.get(text) ?? COLORS.grey,
  });
  if (status === undefined)
    return { left: { text: 'Not Found', color: COLORS.purple }, right: { text: '', color: COLORS.purple } };
  return { left: part(status.health, HEALTH_COLORS), right: part(status.sync, SYNC_COLORS) };
}

function statusOfApplication(name: string, { applications, namespace }: BadgeOptions): Status | undefined {
  const { status, ...app } = applications.get(`${namespace}/${name}`) ?? {};
  if (!('metadata' in app)) return undefined;
  const { revisions = [], revision = '' } = status?.operationState?.syncResult ?? {};
  return {
    health: status?.health?.status ?? '',
    sync: status?.sync?.status ?? '',
    revision: revisions[0] ?? revision,
    name,
  };
}

/** One application that is not healthy or not synced makes the badge of all of them so. */
function withProjects(status: Status, projects: readonly string[], options: BadgeOptions): Status {
  const inNamespace = [...options.applications.values()].filter(
    ({ metadata }) => metadata.namespace === options.namespace,
  );
  const apps = filterByProjects(inNamespace, projects);
  if (apps.length === 0) return status;
  const isHealthy = apps.every((app) => app.status?.health?.status === 'Healthy');
  const isSynced = apps.every((app) => app.status?.sync?.status === 'Synced');
  return {
    ...status,
    // An application that is asked for as well keeps its own problem.
    health: isHealthy && status.health !== 'Degraded' ? 'Healthy' : 'Degraded',
    sync: isSynced && status.sync !== 'OutOfSync' ? 'Synced' : 'OutOfSync',
  };
}

/** Makes the handler of `/api/badge`. Everybody may use it. */
export function createBadgeHandler(
  options: BadgeOptions,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    let query: Query;
    try {
      query = parseQuery(rawQuery(request));
    } catch {
      query = new Map();
    }
    const badge = badgeFor(query, options);
    if (badge === undefined) {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, {
      'content-type': 'image/svg+xml',
      // Else pages would show an old status.
      'cache-control': 'private, no-store',
      // Lets scripts of other sites load a badge.
      'access-control-allow-origin': '*',
    });
    response.end(badge);
  };
}
