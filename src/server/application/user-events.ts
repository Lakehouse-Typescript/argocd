/** Records what users do with applications, for `kubectl get events` and the log. */
import type { Application, ResourceNode } from '../../api/types.ts';
import { eventLabels } from '../../controller/event-labels.ts';
import { errorMessage } from '../../errors.ts';
import { type EventReason, getAppProject } from '../../project/index.ts';
import type { ServerCall } from '../../rpc/index.ts';
import type { ApplicationContext } from './context.ts';
import { nameOfUser } from './finder.ts';

type Context = Pick<ApplicationContext, 'audit' | 'logger' | 'projectContext' | 'settings'>;
type User = Pick<ServerCall, 'claims'>;

/** @param action What the user did, such as `deleted application`. */
export async function recordForApplication(
  { audit, logger, projectContext, settings }: Context,
  application: Application,
  reason: EventReason,
  action: string,
  call: User,
): Promise<void> {
  const user = nameOfUser(call);
  let project: ReturnType<typeof getAppProject> | undefined;
  try {
    project = getAppProject(application, projectContext);
  } catch (error) {
    logger.warn(errorMessage(error));
  }
  const labels = eventLabels(application, project, settings);
  await audit.logAppEvent(application, {
    type: 'Normal',
    reason,
    message: `${user} ${action}`,
    user,
    labels,
  });
}

/** @param action What the user did, such as `patched resource`. */
export function recordForResource(
  { audit }: Pick<Context, 'audit'>,
  resource: ResourceNode,
  reason: EventReason,
  action: string,
  call: User,
): Promise<void> {
  const user = nameOfUser(call);
  return audit.logResourceEvent(resource, { type: 'Normal', reason, message: `${user} ${action}`, user });
}
