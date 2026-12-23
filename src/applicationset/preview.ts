/** What the API server does with ApplicationSets that users have not created yet. */
import type { Application, ApplicationSet } from '../api/types.ts';
import { ArgoError, wrapError } from '../errors.ts';
import { createLogger, type Logger, silentLogger } from '../log.ts';
import { describeInvalidGenerators } from './application-set.ts';
import { generateApplications } from './generate.ts';
import type { GeneratorServices } from './generators/index.ts';
import { decode } from './schema.ts';

/**
 * Checks an ApplicationSet of a user of the API server and returns the project of its Applications. Throws
 * INVALID_ARGUMENT when its generators are unknown, or when its project depends on parameters: nobody could say then
 * whether the user may use the project.
 */
export function projectOfApplicationSet(appSet: ApplicationSet, logger: Logger = silentLogger): string {
  const { project = '' } = appSet.spec.template.spec;
  if (project.includes('{{'))
    throw new ArgoError(
      'INVALID_ARGUMENT',
      'the Argo CD API does not currently support creating ApplicationSets with templated `project` fields',
    );
  const problem = describeInvalidGenerators(appSet, logger);
  if (problem === undefined) return project;
  logger.warn(problem);
  throw new ArgoError('INVALID_ARGUMENT', problem);
}

/** Options of {@link previewApplications} and {@link previewStatus}. */
export interface PreviewOptions {
  /** Users see the results, so secrets that generators refer to must have the label for tokens. */
  services: GeneratorServices;
  signal?: AbortSignal;
}

/**
 * The Applications that an ApplicationSet would have, for `argocd appset generate`. The caller checks first what the
 * user may do. The error has the log of all problems.
 */
export async function previewApplications(
  appSet: ApplicationSet,
  options: PreviewOptions,
): Promise<Application[]> {
  const lines: string[] = [];
  const logger = createLogger({ write: (line) => lines.push(`${line}\n`) });
  try {
    return await generate(appSet, options, logger);
  } catch (error) {
    const { code, message, cause } = asPreviewError(error);
    throw new ArgoError(code, `${message}\n${lines.join('')}`, { cause });
  }
}

/** An ApplicationSet as it would be after its creation: its status lists the Applications. For a dry run. */
export async function previewStatus(
  appSet: ApplicationSet,
  options: PreviewOptions,
): Promise<ApplicationSet> {
  let applications: Application[];
  try {
    applications = await generate(appSet, options, options.services.logger);
  } catch (error) {
    throw asPreviewError(error);
  }
  const byName = new Map(applications.map(({ metadata }) => [metadata.name ?? '', metadata]));
  const resources = [...byName].map(([name, { namespace }]) => ({
    ...(namespace && { namespace }),
    name,
    health: {},
  }));
  return { ...appSet, status: { ...appSet.status, resources } };
}

const asPreviewError = (error: unknown): ArgoError =>
  wrapError('unable to generate Applications of ApplicationSet: error generating applications', error);

async function generate(
  given: ApplicationSet,
  { services, signal }: PreviewOptions,
  logger: Logger,
): Promise<Application[]> {
  const appSet = decode(given, 'ApplicationSet');
  // Strict in any case: otherwise users could send any secret of Argo CD to a server of theirs.
  const scm = { ...services.scm, isStrict: true };
  const { applications, failure } = await generateApplications(
    { ...services, scm, appSet, signal },
    logger.with({ applicationset: appSet.metadata.name ?? '' }),
  );
  if (failure) throw failure.error;
  return applications;
}
