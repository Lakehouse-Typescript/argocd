import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApplicationTree, ResourceNode } from '../../src/api/types.ts';
import {
  BOX_HEIGHT,
  BOX_WIDTH,
  type Box,
  buildResources,
  filterResources,
  fitsFilter,
  flatten,
  type Layout,
  layoutTree,
  NO_RESOURCE_FILTER,
  neighbour,
  parseResourceFilter,
  worstHealth,
  writeResourceFilter,
} from '../../src/ui/lib/resource-tree.ts';
import { visibleRange } from '../../src/ui/lib/virtual.ts';

const node = (kind: string, name: string, parent?: [kind: string, name: string]): ResourceNode => ({
  version: 'v1',
  kind,
  namespace: 'web',
  name,
  uid: `${kind}-${name}`,
  ...(parent ? { parentRefs: [{ kind: parent[0], namespace: 'web', name: parent[1] }] } : {}),
});
const TREE: ApplicationTree = {
  nodes: [
    { ...node('Pod', 'web-1', ['ReplicaSet', 'web-abc']), health: { status: 'Degraded' } },
    node('Service', 'web'),
    node('ReplicaSet', 'web-abc', ['Deployment', 'web']),
    { ...node('Deployment', 'web'), health: { status: 'Progressing' } },
  ],
  orphanedNodes: [node('ConfigMap', 'left-over')],
};
const NOTHING = { folded: new Set<string>(), unfolded: new Set<string>() };
const namesOf = (layout: Layout): string[] =>
  layout.boxes.map((box) => (box.type === 'group' ? `${box.members.length} ${box.kind}` : box.resource.name));

describe('buildResources', () => {
  it('puts children below their parents and workloads first', () => {
    const roots = buildResources(TREE);
    assert.deepEqual(
      flatten(roots).map(({ kind }) => kind),
      ['Deployment', 'ReplicaSet', 'Pod', 'Service'],
    );
  });
  it('adds what is missing in the cluster, without hooks', () => {
    const roots = buildResources(TREE, [
      {
        version: 'v1',
        kind: 'Secret',
        namespace: 'web',
        name: 'key',
        status: 'OutOfSync',
        health: { status: 'Missing' },
      },
      { version: 'v1', kind: 'Job', namespace: 'web', name: 'migrate', hook: true },
      { version: 'v1', kind: 'Service', namespace: 'web', name: 'web', status: 'Synced' },
    ]);
    assert.deepEqual(
      roots.map(({ name, sync }) => [name, sync]),
      [
        ['web', undefined],
        ['web', 'Synced'],
        ['key', 'OutOfSync'],
      ],
    );
  });
  it('shows orphans only when asked', () => {
    assert.equal(flatten(buildResources(TREE, [], { hasOrphans: true })).at(-1)?.isOrphan, true);
  });
  it('survives resources that own each other', () => {
    const roots = buildResources({
      nodes: [node('A', 'a', ['B', 'b']), node('B', 'b', ['A', 'a']), node('C', 'c', ['C', 'c'])],
    });
    assert.equal(flatten(roots).length, 3);
  });
});

describe('the filter of resources', () => {
  const roots = buildResources(TREE);
  it('keeps what is above a hit', () => {
    const kept = filterResources(roots, { ...NO_RESOURCE_FILTER, kinds: ['Pod'] });
    assert.deepEqual(
      flatten(kept).map(({ kind }) => kind),
      ['Deployment', 'ReplicaSet', 'Pod'],
    );
  });
  it('searches kinds and names', () => {
    const [deployment] = roots;
    assert.ok(deployment && fitsFilter(deployment, { ...NO_RESOURCE_FILTER, search: 'depl web' }));
    assert.ok(deployment && !fitsFilter(deployment, { ...NO_RESOURCE_FILTER, search: 'pod' }));
  });
  it('is written into the address', () => {
    const text = 'kind:Pod,kind:Job,health:Degraded,name:web';
    const filter = parseResourceFilter(text);
    assert.deepEqual(filter, { search: 'web', kinds: ['Pod', 'Job'], health: ['Degraded'], sync: [] });
    assert.equal(writeResourceFilter(filter), text);
    assert.equal(writeResourceFilter(parseResourceFilter('nonsense,:,kind:')), undefined);
  });
  it('finds the worst health', () => {
    assert.equal(worstHealth(roots), 'Degraded');
    assert.equal(worstHealth([]), undefined);
  });
});

describe('layoutTree', () => {
  it('places children to the right and parents in their middle', () => {
    const many = [1, 2, 3].map((index) => node('Pod', `web-${index}`, ['Deployment', 'web']));
    const { boxes } = layoutTree(
      buildResources({ nodes: [node('Deployment', 'web'), ...many] }),
      'root',
      NOTHING,
    );
    const [deployment, first, second, third] = boxes;
    assert.ok(deployment && first && second && third);
    assert.ok(first.x > deployment.x + BOX_WIDTH);
    assert.equal(deployment.y, second.y);
    assert.ok(second.y - first.y >= BOX_HEIGHT);
  });

  it('never puts two boxes onto each other', () => {
    // A tree of 3 levels with uneven numbers of children.
    const nodes = Array.from({ length: 60 }, (_, index) =>
      node(
        `Kind${index % 7}`,
        `n${index}`,
        index > 4 ? [`Kind${Math.floor(index / 5) % 7}`, `n${Math.floor(index / 5)}`] : undefined,
      ),
    );
    const { boxes, width, height } = layoutTree(buildResources({ nodes }), 'root', NOTHING);
    assert.equal(boxes.length, 60);
    const isApart = (a: Box, b: Box): boolean => a.x !== b.x || Math.abs(a.y - b.y) >= BOX_HEIGHT;
    for (const [index, box] of boxes.entries()) {
      assert.ok(boxes.slice(index + 1).every((other) => isApart(box, other)));
      assert.ok(box.x + BOX_WIDTH <= width && box.y + BOX_HEIGHT <= height);
    }
  });

  it('folds what a person folds', () => {
    const roots = buildResources(TREE);
    const layout = layoutTree(roots, 'root', { ...NOTHING, folded: new Set(['/ReplicaSet/web/web-abc']) });
    assert.deepEqual(namesOf(layout), ['web', 'web', 'web-abc']);
    const folded = layout.boxes.at(-1);
    assert.equal(folded?.type === 'resource' && folded.descendants, 1);
  });

  it('draws many siblings of a kind as one box', () => {
    const secrets = Array.from({ length: 30 }, (_, index) => node('Secret', `s${index}`));
    const roots = buildResources({ nodes: secrets });
    const layout = layoutTree(roots, 'root', NOTHING);
    assert.deepEqual(namesOf(layout), ['30 Secret']);
    const [group] = layout.boxes;
    assert.ok(group);
    assert.equal(layoutTree(roots, 'root', { ...NOTHING, unfolded: new Set([group.id]) }).boxes.length, 31);
  });

  it('is fast with thousands of resources', () => {
    const nodes = Array.from({ length: 6000 }, (_, index) =>
      index % 3 === 0
        ? node('Deployment', `d${index}`)
        : node('Pod', `p${index}`, ['Deployment', `d${index - (index % 3)}`]),
    );
    const start = performance.now();
    layoutTree(buildResources({ nodes }), 'root', NOTHING);
    assert.ok(performance.now() - start < 1500);
  });

  it('leads the arrow keys from box to box', () => {
    const { boxes } = layoutTree(buildResources(TREE), 'root', NOTHING);
    assert.equal(neighbour(boxes, '/Deployment/web/web', 'right'), '/ReplicaSet/web/web-abc');
    assert.equal(neighbour(boxes, '/Deployment/web/web', 'down'), '/Service/web/web');
    assert.equal(neighbour(boxes, '/Service/web/web', 'up'), '/Deployment/web/web');
    assert.equal(neighbour(boxes, '/Service/web/web', 'down'), undefined);
    assert.equal(neighbour(boxes, '/Deployment/web/web', 'left'), 'root');
  });
});

describe('visibleRange', () => {
  it('renders what is near the window and keeps the height', () => {
    const range = visibleRange(5000, 50, 100_000, 800);
    assert.ok(range.start <= 2000 && range.start > 1980);
    assert.ok(range.end >= 2016 && range.end < 2040);
    assert.equal(range.before + range.after + (range.end - range.start) * 50, 250_000);
  });
  it('stays inside of the list', () => {
    assert.deepEqual(visibleRange(3, 50, -200, 800), { start: 0, end: 3, before: 0, after: 0 });
    assert.deepEqual(visibleRange(0, 50, 1000, 800), { start: 0, end: 0, before: 0, after: 0 });
    assert.equal(visibleRange(10, 50, 100_000, 800).end, 10);
  });
});
