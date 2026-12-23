/** One set of parameters for each directory or file of a Git repository or an OCI artifact. */
import type { GitGenerator, OciGenerator, SourceIntegrity } from '../../api/types.ts';
import { withContext } from '../../errors.ts';
import { effectiveSourceIntegrity } from '../../project/source-integrity.ts';
import { isRefreshRequested } from '../application-set.ts';
import { pathParams } from './paths.ts';
import type { GeneratorContext, GeneratorType } from './types.ts';

const requeueAfterMs = (defaultMs: number): number => defaultMs;

/** The Git generator. */
export const gitGenerator: GeneratorType<GitGenerator> = {
  async generate(spec, context) {
    const { repositories, signal } = context;
    const options = signal ? { signal } : {};
    const integrity = await sourceIntegrity(context);
    const request = async () => ({
      repo: await repository(spec.repoURL, context),
      submoduleEnabled: context.submoduleEnabled,
      revision: spec.revision,
      noRevisionCache: isRefreshRequested(context.appSet),
      verifyCommit: integrity !== undefined,
      ...(integrity && { sourceIntegrity: integrity }),
    });
    const source = {
      kind: 'git' as const,
      async listDirectories() {
        const answer = repositories.getGitDirectories(await request(), options);
        return (await withContext('error retrieving Git Directories', answer)).paths ?? [];
      },
      async getFiles(path: string) {
        const NewGitFileGlobbingEnabled = context.newGitFileGlobbing;
        const answer = repositories.getGitFiles(
          { ...(await request()), path, NewGitFileGlobbingEnabled },
          options,
        );
        return (await withContext('error retrieving Git files', answer)).map ?? {};
      },
    };
    return pathParams(spec, source, context);
  },
  requeueAfterMs,
};

/** The OCI generator. */
export const ociGenerator: GeneratorType<OciGenerator> = {
  async generate(spec, context) {
    const { repositories, signal } = context;
    const options = signal ? { signal } : {};
    const request = async () => ({
      repo: await repository(spec.repoURL, context),
      revision: spec.revision,
      noRevisionCache: isRefreshRequested(context.appSet),
    });
    const source = {
      kind: 'oci' as const,
      async listDirectories() {
        const answer = repositories.getOciDirectories(await request(), options);
        return (await withContext('error retrieving OCI directories', answer)).paths ?? [];
      },
      async getFiles(glob: string) {
        const answer = repositories.getOciFiles({ ...(await request()), glob }, options);
        return (await withContext('error retrieving OCI files', answer)).files ?? {};
      },
    };
    return pathParams(spec, source, context);
  },
  requeueAfterMs,
};

const projectOf = ({ appSet }: GeneratorContext): string => appSet.spec.template.spec.project ?? '';

/** A project that comes out of the template is not known yet. */
const isTemplated = (project: string): boolean => project.includes('{{');

function repository(url: string, context: GeneratorContext) {
  const project = projectOf(context);
  const found = context.database.getRepository(url, isTemplated(project) ? '' : project);
  return withContext('error in GetRepository', found);
}

/** What the project demands of commits. Nothing can be checked when the name of the project is templated. */
async function sourceIntegrity(context: GeneratorContext): Promise<SourceIntegrity | undefined> {
  const { appSet, reader, namespace, signal, logger } = context;
  const name = projectOf(context);
  if (isTemplated(name)) {
    logger.info('Cannot enforce eventual source integrity, app project name is templated');
    return undefined;
  }
  const project = await withContext(
    `error getting project ${name}`,
    reader.get('AppProject', namespace || (appSet.metadata.namespace ?? ''), name, signal),
  );
  return effectiveSourceIntegrity(project, logger);
}
