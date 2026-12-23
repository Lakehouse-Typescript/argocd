/** Access to the applications and projects that the API server stores. */
import type { Application, AppProject, Operation } from '../api/types.ts';
import { ArgoError, isArgoError, wrapError } from '../errors.ts';

/** Reads and changes applications and projects. Failures have the codes `NOT_FOUND`, `CONFLICT` and so on. */
export interface ApplicationClient {
  /** The current version of an application, never one from a cache. */
  get(namespace: string, name: string, signal?: AbortSignal): Promise<Application>;
  /** Replaces an application. Throws `CONFLICT` when somebody changed it since `metadata.resourceVersion`. */
  update(application: Application, signal?: AbortSignal): Promise<Application>;
  /** Changes parts of an application with a JSON patch or a JSON merge patch. */
  patch(
    namespace: string,
    name: string,
    type: 'json' | 'merge',
    patch: unknown,
    signal?: AbortSignal,
  ): Promise<Application>;
  /** Changes parts of a project with a JSON merge patch. */
  patchProject(name: string, patch: unknown, signal?: AbortSignal): Promise<AppProject>;
}

/**
 * Gives an application something to do. The controller does it as soon as it sees it. Throws `FAILED_PRECONDITION`
 * when the application is already busy.
 */
export async function requestOperation(
  client: Pick<ApplicationClient, 'get' | 'update'>,
  { namespace, name }: { namespace: string; name: string },
  operation: Operation,
  signal?: AbortSignal,
): Promise<Application> {
  if (!operation.sync) throw new ArgoError('INVALID_ARGUMENT', 'Operation unspecified');
  while (true) {
    let application: Application;
    try {
      application = await client.get(namespace, name, signal);
    } catch (error) {
      throw wrapError(`error getting application "${name}"`, error);
    }
    if (application.operation)
      throw new ArgoError('FAILED_PRECONDITION', 'another operation is already in progress');
    const { operationState: _, ...status } = application.status ?? {};
    try {
      return await client.update({ ...application, operation, status }, signal);
    } catch (error) {
      if (!isArgoError(error, 'CONFLICT')) throw wrapError(`error updating application "${name}"`, error);
    }
  }
}
