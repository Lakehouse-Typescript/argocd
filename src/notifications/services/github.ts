/** Commit statuses, deployments, comments, check runs and events in GitHub. The recipient has no meaning. */
import { ArgoError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { Location, parseTime, RFC3339, TimeError } from '../../gotemplate/time.ts';
import { anything, flag, integer, list, struct, text } from '../../settings/go-decode.ts';
import {
  compactJson,
  goBool,
  goPointer,
  goSlice,
  goString,
  goStruct,
  optional,
  RawJson,
} from '../go-types.ts';
import { encodeForm } from '../http.ts';
import { repositoryName } from '../text-functions.ts';
import { GitHubApp, GitHubError } from './github-app.ts';
import type { Notification } from './notification.ts';
import {
  connectionFields,
  httpClient,
  type ParseTemplate,
  serviceFactory,
  type Templater,
  templateFields,
} from './service.ts';

const field = optional(goString);

/** What to do in GitHub. Every part is independent of the others. */
export const githubNotification = goStruct('services.GitHubNotification', {
  status: optional(
    goPointer(goStruct('services.GitHubStatus', { state: field, label: field, targetURL: field })),
  ),
  deployment: optional(
    goPointer(
      goStruct('services.GitHubDeployment', {
        state: field,
        environment: field,
        environmentURL: field,
        logURL: field,
        requiredContexts: goSlice(goString),
        autoMerge: optional(goPointer(goBool)),
        transientEnvironment: optional(goPointer(goBool)),
        reference: field,
      }),
    ),
  ),
  pullRequestComment: optional(
    goPointer(goStruct('services.GitHubPullRequestComment', { content: field, commentTag: field })),
  ),
  repoURLPath: field,
  revisionPath: field,
  checkRun: optional(
    goPointer(
      goStruct('services.GitHubCheckRun', {
        name: field,
        details_url: field,
        status: field,
        conclusion: field,
        started_at: field,
        completed_at: field,
        output: optional(
          goPointer(goStruct('services.GitHubCheckRunOutput', { title: field, summary: field, text: field })),
        ),
      }),
    ),
  ),
  repositoryDispatch: optional(
    goPointer(goStruct('services.GitHubRepositoryDispatch', { event_type: field, client_payload: field })),
  ),
});

type Config = NonNullable<ReturnType<(typeof githubNotification)['read']>>;

/** What a rendered notification has in addition to the settings of the template. */
export interface GitHubTarget {
  repoURL: string;
  revision: string;
}

const DEFAULT_REPOSITORY = '{{.app.spec.source.repoURL}}';
const DEFAULT_REVISION = '{{.app.status.operationState.syncResult.revision}}';

const commentTag = (tag: string): string => `<!-- argocd-notifications ${tag} -->`;

/**
 * Renders the parts that the template has. Like in the original, `config` gets the templates that are used when it
 * has none for the repository and the revision.
 */
export function githubTemplater(name: string, config: Config, parse: ParseTemplate): Templater {
  config.repoURLPath ||= DEFAULT_REPOSITORY;
  config.revisionPath ||= DEFAULT_REVISION;
  const { repoURLPath, revisionPath, status, deployment, pullRequestComment, checkRun, repositoryDispatch } =
    config;
  const target = templateFields(name, config, ['repoURLPath', 'revisionPath'], parse);
  const statusFields = status && templateFields(name, status, ['state', 'label', 'targetURL'], parse);
  const deploymentFields =
    deployment &&
    templateFields(
      name,
      deployment,
      ['state', 'environment', 'environmentURL', 'reference', 'logURL'],
      parse,
    );
  const commentFields = pullRequestComment && templateFields(name, pullRequestComment, ['content'], parse);
  const checkRunFields =
    checkRun &&
    templateFields(
      name,
      checkRun,
      ['name', 'details_url', 'status', 'conclusion', 'started_at', 'completed_at'],
      parse,
    );
  const outputFields =
    checkRun?.output && templateFields(name, checkRun.output, ['title', 'summary', 'text'], parse);
  const eventFields =
    repositoryDispatch && templateFields(name, repositoryDispatch, ['event_type', 'client_payload'], parse);

  return (notification, vars) => {
    const { repoURLPath: repoURL, revisionPath: revision } = target(vars);
    const result: NonNullable<Notification['github']> = {
      ...(notification.github ?? { repoURLPath, revisionPath }),
      repoURL,
      revision,
    };
    notification.github = result;
    if (statusFields) result.status = statusFields(vars);
    if (deployment && deploymentFields) {
      const { autoMerge, transientEnvironment, requiredContexts } = deployment;
      result.deployment = {
        ...deploymentFields(vars),
        autoMerge: autoMerge ?? true,
        transientEnvironment: transientEnvironment ?? false,
        ...(requiredContexts ? { requiredContexts } : {}),
      };
    }
    if (commentFields) {
      const { content } = commentFields(vars);
      const tag = pullRequestComment?.commentTag ?? '';
      result.pullRequestComment = {
        content: tag === '' ? content : `${content}\n${commentTag(tag)}`,
        commentTag: tag,
      };
    }
    if (checkRunFields) {
      const output = outputFields ? outputFields(vars) : result.checkRun?.output;
      result.checkRun = { ...checkRunFields(vars), ...(output ? { output } : {}) };
    }
    if (eventFields) result.repositoryDispatch = eventFields(vars);
  };
}

/** GitHub allows only a limited number of statuses for a commit. Trying again does not help. */
export class TooManyStatusesError extends ArgoError {
  constructor(revision: string, context: string) {
    super('FAILED_PRECONDITION', `too many commit statuses for sha ${revision} and context ${context}`);
  }
}

const options = struct('services.GitHubOptions', {
  appID: anything,
  installationID: anything,
  privateKey: text,
  enterpriseBaseURL: text,
  ...connectionFields,
  insecureSkipVerify: flag,
});

const deploymentAnswer = struct('Deployment', { id: integer });
const pullRequestAnswer = struct('PullRequest', { number: integer });
const commentAnswer = struct('services.IssueComment', { id: integer, body: text });

const DEPLOYMENT_PREVIEW =
  'application/vnd.github.ant-man-preview+json, application/vnd.github.flash-preview+json';
const PULL_REQUEST_PREVIEW = 'application/vnd.github.groot-preview+json';
const REACTIONS_PREVIEW = 'application/vnd.github.squirrel-girl-preview';
const CHECK_RUN_PREVIEW = 'application/vnd.github.antiope-preview+json';

/** Where the parts of one notification go. */
interface Target {
  app: GitHubApp;
  /** Path of the repository in the API. */
  path: string;
  revision: string;
  signal: AbortSignal;
}

/** Does everything that the notification has. */
export const github = serviceFactory(options, (settings, context) => {
  const url = settings.enterpriseBaseURL || 'https://api.github.com';
  const app = new GitHubApp(settings, httpClient(context, settings, url), context.now);
  return {
    async send({ message = '', github: notification }, _destination, signal) {
      if (!notification) throw new ArgoError('INVALID_ARGUMENT', 'config is empty');
      const { repoURL = '', revision = '', status, deployment, pullRequestComment } = notification;
      const target = { app, path: repositoryPath(repoURL), revision, signal };
      if (status) await createStatus(target, status, shorten(message, 140));
      if (deployment) await deploy(target, deployment, shorten(message, 140));
      if (pullRequestComment) await comment(target, pullRequestComment);
      if (notification.checkRun) await createCheckRun(target, notification.checkRun);
      if (notification.repositoryDispatch) await dispatchEvent(target, notification.repositoryDispatch);
    },
  };
});

function repositoryPath(url: string): string {
  const [owner, name] = repositoryName(url).split('/');
  if (owner === undefined || name === undefined) {
    throw new ArgoError('INVALID_ARGUMENT', `GitHub.repoURL (${url}) does not have a \`/\``);
  }
  // The names are part of the URL: they must not lead to another place in the API.
  if ([owner, name].some((part) => part === '.' || part === '..')) {
    throw new ArgoError('INVALID_ARGUMENT', `invalid repository ${quote(`${owner}/${name}`)}`);
  }
  return `repos/${pathEscape(owner)}/${pathEscape(name)}`;
}

/** `url.PathEscape` */
const pathEscape = (text: string): string =>
  encodeURIComponent(text)
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%(?:24|26|2B|3A|3D|40)/g, decodeURIComponent);

function shorten(text: string, length: number): string {
  const characters = [...text];
  return characters.length > length ? `${characters.slice(0, length - 3).join('')}...` : text;
}

async function createStatus(
  { app, path, revision, signal }: Target,
  { state = '', targetURL = '', label = '' }: NonNullable<Config['status']>,
  description: string,
): Promise<void> {
  const body = { state, target_url: targetURL, description, context: label };
  const place = revision.split('/').map(pathEscape).join('/');
  try {
    await app.call('POST', `${path}/statuses/${place}`, { body }, signal);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 422) throw new TooManyStatusesError(revision, label);
    throw error;
  }
}

async function deploy(
  { app, path, revision, signal }: Target,
  config: NonNullable<Config['deployment']>,
  description: string,
): Promise<void> {
  const { state = '', environment = '', environmentURL = '', logURL = '' } = config;
  const query = encodeForm(
    Object.entries({ environment, ref: revision }).filter(([, value]) => value !== ''),
  );
  const found = await app.call(
    'GET',
    `${path}/deployments${query === '' ? '' : `?${query}`}`,
    { answer: list(deploymentAnswer) },
    signal,
  );
  const deployment =
    found?.[0] ??
    (await app.call(
      'POST',
      `${path}/deployments`,
      {
        accept: DEPLOYMENT_PREVIEW,
        answer: deploymentAnswer,
        body: {
          ref: config.reference || revision,
          auto_merge: config.autoMerge ?? undefined,
          required_contexts: config.requiredContexts ?? null,
          environment,
          transient_environment: config.transientEnvironment ?? undefined,
        },
      },
      signal,
    ));
  if (deployment?.id === undefined) throw new ArgoError('UNAVAILABLE', 'the deployment of GitHub has no id');
  const body = { state, log_url: logURL, description, environment, environment_url: environmentURL };
  const place = `${path}/deployments/${deployment.id}/statuses`;
  await app.call('POST', place, { accept: DEPLOYMENT_PREVIEW, body }, signal);
}

async function comment(
  { app, path, revision, signal }: Target,
  { content = '', commentTag: tag = '' }: NonNullable<Config['pullRequestComment']>,
): Promise<void> {
  const text = shorten(content, 65_536);
  const pullRequests = await app.call(
    'GET',
    `${path}/commits/${revision.split('/').map(pathEscape).join('/')}/pulls`,
    { accept: PULL_REQUEST_PREVIEW, answer: list(pullRequestAnswer) },
    signal,
  );
  const mark = commentTag(tag);
  // The text has the tag already, but the original adds it once more.
  const body = tag === '' ? text : `${text}\n${mark}`;
  for (const { number = 0 } of pullRequests ?? []) {
    const comments = `${path}/issues/${number}/comments`;
    const existing =
      tag === ''
        ? undefined
        : (
            await app.call(
              'GET',
              number === 0 ? `${path}/issues/comments` : comments,
              { accept: REACTIONS_PREVIEW, answer: list(commentAnswer) },
              signal,
            )
          )?.find((item) => item.body?.includes(mark));
    if (existing) {
      await app.call('PATCH', `${path}/issues/comments/${existing.id ?? 0}`, { body: { body } }, signal);
    } else await app.call('POST', comments, { body: { body } }, signal);
  }
}

async function createCheckRun(
  { app, path, revision, signal }: Target,
  config: NonNullable<Config['checkRun']>,
): Promise<void> {
  const { name = '', details_url = '', conclusion, output } = config;
  const status = config.status || (conclusion ? 'completed' : undefined);
  if ((status === 'completed' || config.completed_at) && !conclusion) {
    throw new ArgoError(
      'INVALID_ARGUMENT',
      'github checkrun: conclusion is required when status is completed or completed_at is set',
    );
  }
  const body = {
    name,
    head_sha: revision,
    details_url,
    external_id: 'argocd-notifications',
    status,
    conclusion: conclusion || undefined,
    started_at: timestamp(config.started_at),
    completed_at: timestamp(config.completed_at),
    output: output
      ? { title: output.title ?? '', summary: output.summary ?? '', text: output.text ?? '' }
      : undefined,
  };
  await app.call('POST', `${path}/check-runs`, { accept: CHECK_RUN_PREVIEW, body }, signal);
}

function timestamp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return parseTime(RFC3339, value, Location.utc).format('2006-01-02T15:04:05.999999999Z07:00');
  } catch (error) {
    if (error instanceof TimeError) throw new ArgoError('INVALID_ARGUMENT', error.message, { cause: error });
    throw error;
  }
}

async function dispatchEvent(
  { app, path, signal }: Target,
  { event_type = '', client_payload = '' }: NonNullable<Config['repositoryDispatch']>,
): Promise<void> {
  const body = { event_type, client_payload: new RawJson(compactJson(client_payload, false)) };
  await app.call('POST', `${path}/dispatches`, { body }, signal);
}
