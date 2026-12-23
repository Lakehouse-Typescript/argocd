/** Changes to applications that several views offer. */
import type { Application } from '../api/types.ts';
import { mapConcurrent } from '../async.ts';
import { errorMessage } from '../errors.ts';
import { showChange } from './application-list-store.tsx';
import { api, notify, notifyError } from './browser.tsx';
import { keyOf } from './lib/application.ts';
import { path } from './lib/request.ts';
import type { SyncRequest } from './lib/sync-options.ts';

const REFRESH = 'argocd.argoproj.io/refresh';

const nameOf = ({ metadata }: Application): string => metadata.name ?? '';

/** Asks the controller to compare again. `hard` also drops the cached manifests. */
export async function refresh(
  application: Application,
  kind: 'normal' | 'hard' = 'normal',
): Promise<Application> {
  const undo = showChange(keyOf(application), (current) => ({
    ...current,
    metadata: { ...current.metadata, annotations: { ...current.metadata.annotations, [REFRESH]: kind } },
  }));
  try {
    return await api.get<Application>(path`/v1/applications/${nameOf(application)}`, {
      query: { refresh: kind, appNamespace: application.metadata.namespace },
    });
  } finally {
    undo();
  }
}

/** Starts a sync. */
export async function sync(application: Application, request: SyncRequest): Promise<Application> {
  const undo = showChange(keyOf(application), (current) => ({ ...current, operation: { sync: {} } }));
  try {
    return await api.post<Application>(path`/v1/applications/${nameOf(application)}/sync`, request);
  } catch (error) {
    undo();
    throw error;
  }
}

/** Requests that run at the same time when many applications are changed. */
const PARALLEL = 6;

/** The outcome for one of many applications. */
export interface Outcome {
  readonly application: Application;
  /** Undefined when it has worked. */
  readonly error: string | undefined;
}

/** Changes many applications and reports what has happened to each. */
export function forEachApplication(
  applications: readonly Application[],
  change: (application: Application) => Promise<unknown>,
  onOutcome?: (outcome: Outcome) => void,
): Promise<Outcome[]> {
  return mapConcurrent(applications, PARALLEL, async (application) => {
    const error = await change(application).then(
      () => undefined,
      (failure: unknown) => errorMessage(failure),
    );
    const outcome = { application, error };
    onOutcome?.(outcome);
    return outcome;
  });
}

/** Refreshes many applications and tells the person how it went. */
export async function refreshAll(applications: readonly Application[]): Promise<void> {
  const outcomes = await forEachApplication(applications, (application) => refresh(application));
  const failed = outcomes.filter(({ error }) => error !== undefined);
  const [first] = failed;
  if (first)
    notifyError(`${failed.length} of ${outcomes.length} applications were not refreshed`, first.error);
  else notify(outcomes.length === 1 ? 'Refreshed' : `Refreshed ${outcomes.length} applications`);
}
