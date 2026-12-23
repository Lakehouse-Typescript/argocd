/** The resources of an application as a tree: what belongs to what, filtered, folded and laid out. */
import type {
  ApplicationTree,
  HealthStatus,
  HealthStatusCode,
  InfoItem,
  ResourceNode,
  ResourceRef,
  ResourceStatus,
  SyncStatusCode,
} from '../../api/types.ts';
import { compareStrings } from '../../json/index.ts';

/** Identifies a resource, whatever its version: `group/kind/namespace/name`. Used in addresses too. */
export const resourceKey = ({ group = '', kind = '', namespace = '', name = '' }: ResourceRef): string =>
  [group, kind, namespace, name].join('/');

/** One resource, with what the tree and the status of the application say about it. */
export interface Resource {
  readonly key: string;
  readonly group: string;
  readonly version: string;
  readonly kind: string;
  readonly namespace: string;
  readonly name: string;
  readonly uid: string | undefined;
  /** Changes whenever the live object changes. */
  readonly resourceVersion: string | undefined;
  /** Set when the resource comes from the sources of the application. */
  readonly status: ResourceStatus | undefined;
  readonly sync: SyncStatusCode | undefined;
  readonly health: HealthStatus | undefined;
  readonly createdAt: string | undefined;
  readonly images: readonly string[];
  readonly info: readonly InfoItem[];
  readonly links: readonly string[];
  /** It is in the namespace of the application, but belongs to no application. */
  readonly isOrphan: boolean;
  readonly children: readonly Resource[];
}

const byRank = (a: Resource, b: Resource): number =>
  kindRank(a) - kindRank(b) ||
  compareStrings(a.kind, b.kind) ||
  compareStrings(a.name, b.name) ||
  compareStrings(a.namespace, b.namespace);

// What runs comes first, since that is what people open the tree for.
const RANKS: Readonly<Record<string, number>> = {
  Application: 0,
  ApplicationSet: 0,
  Deployment: 1,
  Rollout: 1,
  StatefulSet: 1,
  DaemonSet: 1,
  CronJob: 2,
  Job: 2,
  ReplicaSet: 3,
  Pod: 4,
  Service: 5,
  Ingress: 5,
};
const kindRank = ({ kind, isOrphan }: Resource): number =>
  (isOrphan ? 100 : 0) + (Object.hasOwn(RANKS, kind) ? (RANKS[kind] ?? 9) : 9);

/**
 * Joins the live tree with the resources of the status. Those that are missing in the cluster are only in the status.
 * Returns the resources without a parent.
 */
export function buildResources(
  tree: ApplicationTree | undefined,
  statuses: readonly ResourceStatus[] = [],
  { hasOrphans = false } = {},
): readonly Resource[] {
  interface Draft extends Omit<Resource, 'children'> {
    parents: readonly ResourceRef[];
    children: Resource[];
  }
  const drafts = new Map<string, Draft>();
  const statusByKey = new Map(statuses.filter(({ hook }) => !hook).map((item) => [resourceKey(item), item]));
  const add = (node: ResourceNode & ResourceRef, isOrphan: boolean): void => {
    const key = resourceKey(node);
    const status = statusByKey.get(key);
    drafts.set(key, {
      key,
      group: node.group ?? '',
      version: node.version ?? '',
      kind: node.kind ?? '',
      namespace: node.namespace ?? '',
      name: node.name ?? '',
      uid: node.uid,
      resourceVersion: node.resourceVersion,
      status,
      sync: status?.status,
      health: node.health ?? status?.health,
      createdAt: node.createdAt,
      images: node.images ?? [],
      info: node.info ?? [],
      links: node.networkingInfo?.externalURLs ?? [],
      isOrphan,
      parents: node.parentRefs ?? [],
      children: [],
    });
  };
  for (const node of tree?.nodes ?? []) add(node, false);
  if (hasOrphans) for (const node of tree?.orphanedNodes ?? []) add(node, true);
  for (const [key, status] of statusByKey) if (!drafts.has(key)) add({ ...status }, false);

  const roots: Resource[] = [];
  const parentOf = new Map<Draft, Draft>();
  // The first parent that exists wins. Chains that lead back to the resource itself would never be shown.
  const leadsBack = (child: Draft, parent: Draft): boolean => {
    for (let next: Draft | undefined = parent; next; next = parentOf.get(next))
      if (next === child) return true;
    return false;
  };
  for (const draft of drafts.values()) {
    const parent = draft.parents
      .map((reference) => drafts.get(resourceKey(reference)))
      .find((candidate) => candidate !== undefined && !leadsBack(draft, candidate));
    if (parent) {
      parentOf.set(draft, parent);
      parent.children.push(draft);
    } else roots.push(draft);
  }
  for (const draft of drafts.values()) draft.children.sort(byRank);
  return roots.sort(byRank);
}

/** All resources of a tree, parents before children. */
export function flatten(roots: readonly Resource[]): Resource[] {
  const result: Resource[] = [];
  const pending = [...roots].reverse();
  for (let next = pending.pop(); next; next = pending.pop()) {
    result.push(next);
    for (let i = next.children.length - 1; i >= 0; i--) {
      const child = next.children[i];
      if (child) pending.push(child);
    }
  }
  return result;
}

/** Which resources a view shows. Empty lists mean all. */
export interface ResourceFilter {
  readonly search: string;
  readonly kinds: readonly string[];
  readonly health: readonly string[];
  readonly sync: readonly string[];
}

export const NO_RESOURCE_FILTER: ResourceFilter = { search: '', kinds: [], health: [], sync: [] };

export const isFiltered = ({ search, kinds, health, sync }: ResourceFilter): boolean =>
  search !== '' || kinds.length + health.length + sync.length > 0;

const FILTER_FIELDS = { kind: 'kinds', health: 'health', sync: 'sync' } as const;

/** Reads a filter from an address: `kind:Pod,health:Degraded,name:web`. */
export function parseResourceFilter(text: string | null): ResourceFilter {
  const filter = { search: '', kinds: [] as string[], health: [] as string[], sync: [] as string[] };
  for (const part of (text ?? '').split(',')) {
    const colon = part.indexOf(':');
    const field = part.slice(0, colon);
    const value = part.slice(colon + 1);
    if (colon < 1 || value === '') continue;
    if (field === 'name') filter.search = value;
    else if (field === 'kind' || field === 'health' || field === 'sync')
      filter[FILTER_FIELDS[field]].push(value);
  }
  return filter;
}

/** The text of a filter for an address, or undefined when it lets everything through. */
export function writeResourceFilter({ search, kinds, health, sync }: ResourceFilter): string | undefined {
  const parts = [
    ...kinds.map((kind) => `kind:${kind}`),
    ...health.map((status) => `health:${status}`),
    ...sync.map((status) => `sync:${status}`),
    ...(search === '' ? [] : [`name:${search.replaceAll(',', ' ')}`]),
  ];
  return parts.length === 0 ? undefined : parts.join(',');
}

/** Tells whether a resource itself fits. */
export function fitsFilter(resource: Resource, filter: ResourceFilter): boolean {
  const { search, kinds, health, sync } = filter;
  if (kinds.length > 0 && !kinds.includes(resource.kind)) return false;
  if (health.length > 0 && !health.includes(resource.health?.status ?? 'None')) return false;
  if (sync.length > 0 && !sync.includes(resource.sync ?? 'None')) return false;
  const text = `${resource.kind}/${resource.name}`.toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** Keeps the resources that fit and those above them. */
export function filterResources(roots: readonly Resource[], filter: ResourceFilter): readonly Resource[] {
  if (!isFiltered(filter)) return roots;
  return roots.flatMap((resource) => {
    const children = filterResources(resource.children, filter);
    return children.length > 0 || fitsFilter(resource, filter) ? [{ ...resource, children }] : [];
  });
}

const WORST: readonly HealthStatusCode[] = [
  'Degraded',
  'Missing',
  'Unknown',
  'Progressing',
  'Suspended',
  'Healthy',
];

/** The most serious health among some resources and everything below them. */
export function worstHealth(resources: readonly Resource[]): HealthStatusCode | undefined {
  let worst = WORST.length;
  for (const { health } of flatten(resources)) {
    const rank = health?.status ? WORST.indexOf(health.status) : -1;
    if (rank !== -1 && rank < worst) worst = rank;
  }
  return WORST[worst];
}

/** One box of the drawing. */
export type Box = {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly parent: string | undefined;
} & (
  | {
      readonly type: 'resource';
      readonly resource: Resource;
      readonly isFolded: boolean;
      readonly descendants: number;
    }
  /** Many resources of the same kind, drawn as one box until somebody unfolds it. */
  | {
      readonly type: 'group';
      readonly kind: string;
      readonly members: readonly Resource[];
      readonly isFolded: boolean;
    }
);

/** The drawing of a tree. */
export interface Layout {
  readonly boxes: readonly Box[];
  readonly width: number;
  readonly height: number;
}

export const BOX_WIDTH = 236;
export const BOX_HEIGHT = 52;
const COLUMN = BOX_WIDTH + 56;
const ROW = BOX_HEIGHT + 12;
/** More siblings of one kind than this are drawn as one box. */
const GROUP_FROM = 9;

/** What a person has folded and unfolded, by the ids of the boxes. */
export interface Folding {
  readonly folded: ReadonlySet<string>;
  readonly unfolded: ReadonlySet<string>;
}

/** Below this many resources nothing is folded without being asked. */
const FOLD_FROM = 400;

/**
 * Places a tree from left to right. Every resource without shown children has a row of its own, and parents stand in
 * the middle of their children, so that lines never cross.
 *
 * @param rootId the id of the application, which the drawing starts with. It takes the first column.
 */
export function layoutTree(roots: readonly Resource[], rootId: string, folding: Folding): Layout {
  const boxes: Box[] = [];
  const isLarge = flatten(roots).length >= FOLD_FROM;
  let rows = 0;
  let columns = 1;
  const nextRow = (): number => rows++ * ROW;

  /** Draws siblings and returns the vertical position of the middle between the first and the last one. */
  const placeAll = (siblings: readonly Resource[], column: number, parent: string): number | undefined => {
    const positions: number[] = [];
    const byKind = Map.groupBy(siblings, ({ kind, isOrphan }) => `${kind}${isOrphan ? ' (orphan)' : ''}`);
    for (const [label, members] of byKind) {
      const isGroup = members.length >= GROUP_FROM && members.every(({ children }) => children.length === 0);
      if (isGroup) positions.push(placeGroup(members, label, column, parent));
      else for (const member of members) positions.push(place(member, column, parent));
    }
    const [first] = positions;
    const last = positions.at(-1);
    return first === undefined || last === undefined ? undefined : (first + last) / 2;
  };

  const placeGroup = (
    members: readonly Resource[],
    label: string,
    column: number,
    parent: string,
  ): number => {
    const id = `${parent} ${label}`;
    const isFolded = !folding.unfolded.has(id);
    columns = Math.max(columns, column + 1);
    const middle = isFolded ? undefined : placeMembers(members, column + 1, id);
    const y = middle ?? nextRow();
    boxes.push({
      type: 'group',
      id,
      x: column * COLUMN,
      y,
      parent,
      kind: members[0]?.kind ?? '',
      members,
      isFolded,
    });
    return y;
  };

  const placeMembers = (members: readonly Resource[], column: number, parent: string): number | undefined => {
    const positions = members.map((member) => place(member, column, parent));
    return ((positions[0] ?? 0) + (positions.at(-1) ?? 0)) / 2;
  };

  const place = (resource: Resource, column: number, parent: string): number => {
    const { key, children } = resource;
    const isFolded =
      children.length > 0 &&
      (folding.folded.has(key) || (isLarge && column > 1 && !folding.unfolded.has(key)));
    columns = Math.max(columns, column + 1);
    const middle = isFolded ? undefined : placeAll(children, column + 1, key);
    const y = middle ?? nextRow();
    const descendants = children.length === 0 ? 0 : flatten(children).length;
    boxes.push({ type: 'resource', id: key, x: column * COLUMN, y, parent, resource, isFolded, descendants });
    return y;
  };

  placeAll(roots, 1, rootId);
  // Parents are placed after their children; readers and the tab key need them before.
  boxes.sort((a, b) => a.x - b.x || a.y - b.y);
  return {
    boxes,
    width: columns * COLUMN - (COLUMN - BOX_WIDTH),
    height: Math.max(1, rows) * ROW - (ROW - BOX_HEIGHT),
  };
}

/** The box that an arrow key leads to: right to the first child, left to the parent, up and down in the column. */
export function neighbour(
  boxes: readonly Box[],
  id: string,
  direction: 'left' | 'right' | 'up' | 'down',
): string | undefined {
  const current = boxes.find((box) => box.id === id);
  if (!current) return undefined;
  if (direction === 'left') return current.parent;
  if (direction === 'right') return boxes.find(({ parent }) => parent === id)?.id;
  const column = boxes.filter(({ x }) => x === current.x);
  return column[column.indexOf(current) + (direction === 'down' ? 1 : -1)]?.id;
}
