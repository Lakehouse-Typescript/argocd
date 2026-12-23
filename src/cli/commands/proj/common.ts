/** What the commands for projects share. */
import type { AppProject, AppProjectSpec } from '../../../api/types.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';

/** The methods for projects. */
export const projectService = (client: ApiClient) => client.service('project.ProjectService');

/** Connects and gets a project. */
export async function openProject(
  cli: Cli,
  name: string,
): Promise<{ client: ApiClient; project: AppProject }> {
  const client = await cli.connect();
  return { client, project: await projectService(client).get({ name }, { signal: cli.signal }) };
}

/** Sends a changed project. */
export async function updateProject(cli: Cli, client: ApiClient, project: AppProject): Promise<void> {
  await projectService(client).update({ project }, { signal: cli.signal });
}

/** Gets a project, changes its specification in place and sends it, unless `change` returns false. */
export async function changeSpec(
  cli: Cli,
  name: string,
  change: (spec: AppProjectSpec) => boolean | undefined,
): Promise<void> {
  const { client, project } = await openProject(cli, name);
  if (change(project.spec) !== false) await updateProject(cli, client, project);
}
