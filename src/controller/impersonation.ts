/** The service account that syncs and dry runs act as. */
import type { Application, AppProject, Cluster } from '../api/types.ts';
import { ArgoError, wrapError } from '../errors.ts';
import type { Logger } from '../log.ts';
import { deriveServiceAccountToImpersonate } from '../project/destinations.ts';
import type { ControllerSettings } from './ports.ts';

/** What {@link impersonatedUser} decides about. */
export interface ImpersonationQuery {
  settings: ControllerSettings;
  project: AppProject;
  application: Application;
  cluster: Cluster;
  /** Whether to fail when the settings demand impersonation and the project names no account. Defaults to true. */
  canEnforce?: boolean;
  logger: Logger;
}

/** The user to impersonate, or `undefined` to use the controller's own credentials. */
export function impersonatedUser({
  settings,
  project,
  application,
  cluster,
  canEnforce = true,
  logger,
}: ImpersonationQuery): string | undefined {
  if (!settings.isImpersonationEnabled()) return undefined;
  let account: string;
  try {
    account = deriveServiceAccountToImpersonate(project, application, cluster);
  } catch (error) {
    throw wrapError('failed to derive service account to impersonate', error);
  }
  if (account) return account;
  const { namespace = '' } = application.spec.destination;
  if (canEnforce && settings.isImpersonationEnforced()) {
    throw new ArgoError(
      'FAILED_PRECONDITION',
      `no matching service account found for destination server ${cluster.server} and namespace ${namespace}`,
    );
  }
  logger.info(
    `no matching service account found for impersonation (project: ${project.metadata.name}, server: ${cluster.server}, namespace: ${namespace}), falling back to controller service account`,
  );
  return undefined;
}
