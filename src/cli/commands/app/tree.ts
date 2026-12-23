/** Shows the resources of an application as a tree. */
import type { Application, ResourceNode } from '../../../api/types.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { humanDuration } from '../../time.ts';
import { type AppName, appService, getApp } from './common.ts';
import { type ResourceState, resourceStates } from './resource-states.ts';

/** Resources and what they have created. */
export class ResourceTree {
  /** Resources that no other one has created. */
  readonly roots: readonly ResourceNode[];
  readonly #children = new Map<string, ResourceNode[]>();

  constructor(nodes: readonly ResourceNode[]) {
    // Like in the original, the last resource with an identifier wins.
    const byId = new Map(nodes.map((node) => [node.uid ?? '', node]));
    const roots = new Set<ResourceNode>();
    for (const { uid = '', parentRefs } of nodes) {
      const node = byId.get(uid);
      if (node === undefined) continue;
      const parent = parentRefs?.[0]?.uid;
      if (parentRefs === undefined || parentRefs.length === 0) roots.add(node);
      else this.#children.set(parent ?? '', [...(this.#children.get(parent ?? '') ?? []), node]);
    }
    this.roots = [...roots];
  }

  /** Makes a line for every resource below the roots. The function gets the lines that show the tree. */
  lines(format: (node: ResourceNode, prefix: string) => string): string[] {
    const lines: string[] = [];
    const add = (node: ResourceNode, isLast: readonly boolean[], above: ReadonlySet<ResourceNode>): void => {
      lines.push(format(node, prefixOf(isLast)));
      const children = (this.#children.get(node.uid ?? '') ?? []).filter((child) => !above.has(child));
      children.forEach((child, index) => {
        add(child, [...isLast, index === children.length - 1], new Set([...above, child]));
      });
    };
    for (const root of this.roots) add(root, [], new Set([root]));
    return lines;
  }
}

/** The lines before a resource; for each level, whether it is the last child there. */
function prefixOf(isLast: readonly boolean[]): string {
  const branches = isLast.slice(0, -1).map((last) => (last ? '  ' : '│ '));
  const own = isLast.at(-1);
  return branches.join('') + (own === undefined ? '' : own ? '└─' : '├─');
}

/** The age, the health and its reason, as tables show them. */
export const healthColumns = ({
  health,
  createdAt,
}: ResourceNode): Record<'age' | 'health' | 'reason', string> => ({
  age: createdAt === undefined ? '<unknown>' : humanDuration(Date.now() - Date.parse(createdAt)),
  health: health?.status ?? '',
  reason: health?.message ?? '',
});

/** Prints the tree of the resources of an application, after an empty line. */
export async function printTree(
  cli: Cli,
  client: ApiClient,
  app: AppName,
  isDetailed: boolean,
): Promise<void> {
  const query = { applicationName: app.name, name: app.name, appNamespace: app.appNamespace };
  const { nodes = [] } = await appService(client).resourceTree(query, { signal: cli.signal });
  const states = statesByName(await getApp(cli, client, app));
  if (nodes.length === 0) return;
  const lines = new ResourceTree(nodes).lines((node, prefix) => {
    const { kind = '', name = '' } = node;
    const { age, health, reason } = healthColumns(node);
    const state = states.get(`${kind}/${name}`);
    const title = `${prefix}${kind}/${name}\t${state?.status ?? ''}\t${state?.health ?? health}`;
    const message = state?.message ?? '';
    return isDetailed ? `${title}\t${age}\t${message}\t${reason}` : `${title}\t${message}`;
  });
  cli.printLine();
  cli.printTable([
    isDetailed ? 'KIND/NAME\tSTATUS\tHEALTH\tAGE\tMESSAGE\tREASON' : 'KIND/NAME\tSTATUS\tHEALTH\tMESSAGE',
    ...lines,
  ]);
}

const statesByName = (app: Application): Map<string, ResourceState> =>
  new Map(resourceStates(app).map((state) => [`${state.kind}/${state.name}`, state]));
