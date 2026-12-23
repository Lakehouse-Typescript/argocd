/** The resources of an application as tables show them, and the choice of some of them. */
import type { Application, SyncOperationResource } from '../../../api/types.ts';
import { ArgoError } from '../../../errors.ts';
import { compareStrings, withoutEmpty } from '../../../json/index.ts';

/** One row of the table of resources. */
export interface ResourceState {
  readonly group: string;
  readonly kind: string;
  readonly namespace: string;
  readonly name: string;
  status: string;
  health: string;
  hook: string;
  message: string;
}

/** Text that is the same for the same resource. */
export const stateKey = ({ group, kind, namespace, name }: ResourceName): string =>
  `${group ?? ''}/${kind ?? ''}/${namespace ?? ''}/${name ?? ''}`;

/** What identifies a resource. */
export interface ResourceName {
  readonly group?: string;
  readonly kind?: string;
  readonly namespace?: string;
  readonly name?: string;
}

/** The resources of the last operation, and then the others. With `selected`, only those that match. */
export function resourceStates(app: Application, selected: readonly Selection[] = []): ResourceState[] {
  const { resources = [], operationState } = app.status ?? {};
  const others = new Map(resources.map((resource) => [stateKey(resource), resource]));
  const states = (operationState?.syncResult?.resources ?? []).map((result): ResourceState => {
    const { group = '', kind = '', namespace = '', name = '', message = '', hookType = '' } = result;
    const key = stateKey(result);
    const resource = hookType === '' ? others.get(key) : undefined;
    others.delete(key);
    return {
      ...{ group, kind, namespace, name },
      status: (resource === undefined ? result.hookPhase : resource.status) ?? '',
      health: (resource === undefined ? result.status : resource.health?.status) ?? '',
      hook: hookType,
      message,
    };
  });
  const rest = [...others].sort(([a], [b]) => compareStrings(a, b));
  for (const [, { group = '', kind = '', namespace = '', name = '', status = '', health }] of rest)
    states.push({
      ...{ group, kind, namespace, name, status },
      health: health?.status ?? '',
      hook: '',
      message: '',
    });
  return selected.length === 0 ? states : states.filter((state) => isSelected(state, selected));
}

/** Chooses resources, or keeps them out. `*` matches everything. */
export interface Selection extends SyncOperationResource {
  readonly isExclusion: boolean;
}

/** True when a resource matches one of the selections, or there are only exclusions, and no exclusion matches. */
export function isSelected(resource: ResourceName, selections: readonly Selection[]): boolean {
  const matching = selections.filter((selection) => matches(selection, resource));
  if (matching.some(({ isExclusion }) => isExclusion)) return false;
  return matching.length > 0 || selections.every(({ isExclusion }) => isExclusion);
}

function matches(selection: Selection, resource: ResourceName): boolean {
  const { group = '', kind = '', namespace = '', name = '' } = resource;
  const isMatch = (wanted = '', value: string): boolean => wanted === '*' || wanted === value;
  return (
    isMatch(selection.group, group) &&
    isMatch(selection.kind, kind) &&
    isMatch(selection.name, name) &&
    (!selection.namespace || isMatch(selection.namespace, namespace))
  );
}

/** The resources of an application that match, for a request to sync them. */
export const selectedResources = (
  app: Application,
  selections: readonly Selection[],
): SyncOperationResource[] =>
  selections.length === 0
    ? []
    : (app.status?.resources ?? [])
        .filter((resource) => isSelected(resource, selections))
        .map(({ group, kind = '', name = '', namespace }) => ({
          ...withoutEmpty({ group, namespace }),
          ...{ kind, name },
        }));

/** Reads selections of the form `[!]GROUP:KIND:[NAMESPACE/]NAME`. */
export const parseSelections = (texts: readonly string[]): Selection[] =>
  texts.map((text) => {
    const isExclusion = text.startsWith('!');
    const resource = isExclusion ? text.slice(1) : text;
    const [group, kind, path, ...rest] = resource.split(':');
    if (group === undefined || kind === undefined || path === undefined || rest.length > 0)
      throw invalid(`resource should have GROUP:KIND:NAME, but instead got: ${resource}`);
    const names = path.split('/');
    if (names.length > 2)
      throw invalid(
        `resource with namespace should have GROUP:KIND:NAMESPACE/NAME, but instead got: ${resource}`,
      );
    const [name = '', namespace] = names.reverse();
    return { ...withoutEmpty({ group, namespace }), kind, name, isExclusion };
  });

const invalid = (message: string): ArgoError => new ArgoError('INVALID_ARGUMENT', message);
