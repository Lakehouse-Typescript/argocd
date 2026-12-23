/** Checks generated Applications before they reach the cluster. */
import type { Application, ApplicationSet } from '../api/types.ts';
import { qualifiedName } from '../application/index.ts';
import { errorMessage, isArgoError } from '../errors.ts';
import { getDestinationCluster } from '../project/destinations.ts';
import type { GeneratorServices } from './generators/index.ts';

/**
 * What is wrong with Applications, by their qualified names. When two have the same name, neither can be used.
 *
 * @param signal Stops requests for projects.
 */
export async function validateApplications(
  applications: readonly Application[],
  { metadata }: ApplicationSet,
  { reader, database, namespace }: Pick<GeneratorServices, 'reader' | 'database' | 'namespace'>,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const problems = new Map<string, string>();
  const names = new Set<string>();
  const appSetName = metadata.name ?? '';
  const describe = async ({ metadata: { name = '' }, spec }: Application): Promise<string | undefined> => {
    if (name === '')
      return `ApplicationSet ${appSetName} contains an application with no name; a name must be set in the template's metadata.name or via a templatePatch (generateName is not supported)`;
    if (names.has(name))
      return `ApplicationSet ${appSetName} contains applications with duplicate name: ${name}`;
    names.add(name);
    const { project = '' } = spec;
    try {
      await reader.get('AppProject', namespace, project, signal);
    } catch (error) {
      if (!isArgoError(error, 'NOT_FOUND')) throw error;
      return `application references project ${project} which does not exist`;
    }
    try {
      // An empty destination is missing in a decoded Application.
      getDestinationCluster(spec.destination ?? {}, database);
      return undefined;
    } catch (error) {
      return `application destination spec is invalid: ${errorMessage(error)}`;
    }
  };
  for (const application of applications) {
    const problem = await describe(application);
    if (problem !== undefined) problems.set(qualifiedName(application), problem);
  }
  return problems;
}
