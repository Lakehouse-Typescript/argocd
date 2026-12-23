/** Finds the ApplicationSets that a webhook event concerns. */
import type {
  ApplicationSetGenerator,
  ApplicationSetNestedGenerator,
  MatrixGenerator,
  MergeGenerator,
  PullRequestGenerator,
} from '../api/types.ts';
import { throwIfAborted } from '../async.ts';
import { errorMessage } from '../errors.ts';
import { equalsFold } from '../jsonnet/text.ts';
import type { Logger } from '../log.ts';
import { type PullRequestEvent, parseRevision, type WebhookEvent } from '../webhook/events.ts';
import {
  apiUrlTest,
  hostOf,
  isRevisionWanted,
  normalizeOciUrl,
  repositoryUrlTest,
} from '../webhook/targets.ts';
import { type GeneratorContext, nestedGenerator, plainParams } from './generators/index.ts';
import { Renderer, renderGenerator } from './render.ts';

/** Says whether something has changed for a Git, OCI or pull request generator. */
export type ChangeTest = (generator: Pick<ApplicationSetGenerator, 'git' | 'oci' | 'pullRequest'>) => boolean;

/** What to look for after an event; `undefined` when it does not concern any generator. */
export function changeTest(event: WebhookEvent, logger: Logger): ChangeTest | undefined {
  try {
    switch (event.type) {
      case 'push': {
        // The original does not look at the tags of GitLab either.
        if (event.isTag) return undefined;
        const { repositoryUrl, revision, touchedHead } = event;
        logger.info(
          `Received push event repo: ${repositoryUrl}, revision: ${revision}, touchedHead: ${touchedHead}`,
        );
        const isRepository = repositoryUrlTest(repositoryUrl);
        return ({ git }) =>
          git !== undefined &&
          isRepository(git.repoURL ?? '') &&
          isBranchTouched(git.revision ?? '', revision, touchedHead);
      }
      case 'registry': {
        const url = `oci://${event.registry}/${event.repository}`;
        logger.info(`Received registry webhook event repo: ${url}, tag: ${event.tag}`);
        const repository = normalizeOciUrl(url);
        return ({ oci }) =>
          oci !== undefined &&
          normalizeOciUrl(oci.repoURL ?? '') === repository &&
          isRevisionWanted(event.tag, oci.revision ?? '');
      }
      case 'pullRequest': {
        const isConcerned = pullRequestTest(event, logger);
        return isConcerned && (({ pullRequest }) => pullRequest !== undefined && isConcerned(pullRequest));
      }
      default:
        return undefined;
    }
  } catch (error) {
    logger.error(`Ignoring webhook event: ${errorMessage(error)}`);
    return undefined;
  }
}

/** True when a push to `revision` changes what the target revision of a generator stands for. */
export function isBranchTouched(target: string, revision: string, touchedHead: boolean): boolean {
  const short = parseRevision(target);
  if (short === 'HEAD' || short === '') return touchedHead;
  return short === revision || target === revision;
}

/** Actions that change which pull requests there are, or what a generator tells about them. */
const ACTIONS: Readonly<Record<PullRequestEvent['provider'], readonly string[]>> = {
  gitHub: ['opened', 'closed', 'synchronize', 'labeled', 'reopened', 'unlabeled'],
  gitLab: ['open', 'close', 'reopen', 'update', 'merge'],
  azureDevOps: ['git.pullrequest.created', 'git.pullrequest.merged', 'git.pullrequest.updated'],
};

function pullRequestTest(
  event: PullRequestEvent,
  logger: Logger,
): ((generator: PullRequestGenerator) => boolean) | undefined {
  if (!ACTIONS[event.provider].includes(event.action)) return undefined;
  switch (event.provider) {
    case 'gitHub': {
      const isApi = apiUrlTest(event.repositoryUrl);
      return ({ github }) => {
        const { owner = '', repo = '', api } = github ?? {};
        return (
          github !== undefined &&
          equalsFold(owner, event.owner) &&
          equalsFold(repo, event.repository) &&
          isApi(api || 'https://api.github.com/')
        );
      };
    }
    case 'gitLab': {
      const host = hostOf(event.repositoryUrl);
      return ({ gitlab }) => {
        const { project = '', api } = gitlab ?? {};
        if (!gitlab || (project !== event.projectId && !equalsFold(project, event.projectPath))) return false;
        try {
          return hostOf(api || 'https://gitlab.com/') === host;
        } catch (error) {
          logger.error(errorMessage(error));
          return false;
        }
      };
    }
    case 'azureDevOps':
      return ({ azuredevops }) =>
        (azuredevops?.project ?? '') === event.project &&
        (azuredevops?.repo ?? '') === event.repository &&
        azuredevops !== undefined;
  }
}

/** What to look for, and how to run generators that others depend on. */
interface Look {
  readonly isChanged: ChangeTest;
  readonly context: GeneratorContext;
}

/**
 * True when a generator of an ApplicationSet gives other parameters after a change, or when only running it could tell.
 * Generators in a matrix may use parameters of others, so that some of them run here.
 */
export async function isConcerned(isChanged: ChangeTest, context: GeneratorContext): Promise<boolean> {
  for (const generator of context.appSet.spec.generators ?? [])
    if (await concernsGenerator(generator, { isChanged, context })) return true;
  return false;
}

// Nobody but the plugin knows what it depends on.
const concernsGenerator = async (generator: ApplicationSetGenerator, look: Look): Promise<boolean> =>
  look.isChanged(generator) || generator.plugin !== undefined || (await concernsChildren(generator, look));

async function concernsChildren({ matrix, merge }: ApplicationSetGenerator, look: Look): Promise<boolean> {
  try {
    if (matrix && (await concernsMatrix(matrix, look))) return true;
  } catch (error) {
    giveUp(error, look);
  }
  try {
    return merge !== undefined && (await concernsMerge(merge, look));
  } catch (error) {
    return giveUp(error, look);
  }
}

/** The reconciler tells users about generators that do not work. */
function giveUp(error: unknown, { context: { logger, signal } }: Look): false {
  throwIfAborted(signal);
  logger.error(errorMessage(error));
  return false;
}

async function concernsMatrix({ generators }: MatrixGenerator, look: Look): Promise<boolean> {
  const [first, second, ...more] = generators ?? [];
  if (!first || !second || more.length > 0) return false;
  if (look.isChanged(first)) return true;
  const outer = nested(first);
  if (await concernsChildren(outer, look)) return true;
  const inner = nested(second);
  const { context } = look;
  for (const params of await plainParams(outer, context)) {
    const rendered = renderGenerator(inner, new Renderer(params, context.appSet.spec));
    if (await concernsGenerator(rendered, look)) return true;
  }
  return concernsGenerator(inner, look);
}

async function concernsMerge({ generators }: MergeGenerator, look: Look): Promise<boolean> {
  for (const child of generators ?? [])
    if (look.isChanged(child) || (await concernsChildren(nested(child), look))) return true;
  return false;
}

const nested = (generator: ApplicationSetNestedGenerator): ApplicationSetGenerator =>
  nestedGenerator(generator, 'Failed to unmarshall nested merge generator');
