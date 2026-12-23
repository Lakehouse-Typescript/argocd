/** Shows the logs of the pods of an application. */
import type { Readable } from 'node:stream';
import type { ApplicationTree, ResourceNode } from '../../api/types.ts';
import { throwIfAborted } from '../../async.ts';
import type { KubeClient } from '../../cluster/client.ts';
import { errorMessage } from '../../errors.ts';
import { toLower } from '../../gotemplate/text.ts';
import { keyText } from '../../kube/types.ts';
import type { messages, ServerCall } from '../../rpc/index.ts';
import { StatusError } from '../../settings/index.ts';
import { type Parts, step } from './context.ts';
import {
  isAfter,
  type LogLine,
  lineWithoutTime,
  mergeLogs,
  messageTime,
  parseLogTime,
  readLogLines,
} from './log-lines.ts';
import { destinationOf } from './state.ts';

/**
 * Yields the lines of all pods that the query selects, in the order of their times. The last entry has `last` set, so
 * that clients can tell a log that has ended from a lost connection.
 */
export async function* podLogs(
  parts: Parts,
  request: messages.ApplicationPodLogsQuery,
  call: ServerCall,
): AsyncGenerator<messages.LogEntry, void, undefined> {
  const { context, finder, states } = parts;
  const query =
    request.podName === undefined ? request : { ...request, kind: 'Pod', resourceName: request.podName };
  const until = query.untilTime
    ? await step('invalid untilTime parameter value', () => parseLogTime(query.untilTime ?? '').time)
    : undefined;
  const isWanted = lineFilter(query);

  const { application, project } = await finder.known(call, 'get', query);
  context.access.require(call, 'logs', 'get', finder.rbacNameOf(application));
  const tree = await step('error getting app resource tree', () => states.tree(application, call));
  const { access } = await destinationOf(context, application, project);
  const pods = selectedPods(tree, query);
  if (pods.length === 0) return;
  const limit = await step('error getting MaxPodLogsToRender config', () =>
    context.settings.getMaxPodLogsToRender(),
  );
  if (pods.length > limit) {
    const message = 'max pods to view logs are reached. Please provide more granular query';
    throw new StatusError('InvalidArgument', message);
  }

  const logs = await Promise.all(pods.map((pod) => openLog(access.client, pod, query, call.signal)));
  const onAbort = (): void => {
    for (const log of logs) if (typeof log !== 'string') log.stream.destroy();
  };
  call.signal.addEventListener('abort', onAbort, { once: true });
  try {
    throwIfAborted(call.signal);
    const sources = logs.map((log) =>
      typeof log === 'string' ? only(lineWithoutTime(log)) : readLogLines(log.podName, log.stream),
    );
    for await (const line of mergeLogs(sources)) {
      if (!isWanted(line.content)) continue;
      const isLast = until !== undefined && isAfter(line.time, until);
      yield entryOf(line, isLast);
      if (isLast) return;
    }
    const now = new Date(context.now()).toISOString();
    yield entryOf({ content: '', podName: '', ...parseLogTime(now) }, true);
  } finally {
    call.signal.removeEventListener('abort', onAbort);
    onAbort();
  }
}

async function* only<T>(item: T): AsyncGenerator<T, void, undefined> {
  yield item;
}

const entryOf = ({ content, podName, time, timeText }: LogLine, last: boolean): messages.LogEntry => ({
  content,
  podName,
  timeStamp: messageTime(time),
  timeStampStr: timeText,
  last,
});

/** Selects the lines with a text, or with `!` in front of it those without. */
function lineFilter({
  filter,
  matchCase = false,
}: messages.ApplicationPodLogsQuery): (line: string) => boolean {
  if (!filter) return () => true;
  const isInverse = filter.startsWith('!');
  const fold = (text: string): string => (matchCase ? text : toLower(text));
  const wanted = fold(isInverse ? filter.slice(1) : filter);
  return (line) => fold(line).includes(wanted) !== isInverse;
}

/**
 * Opens the log of a pod. Kubernetes refuses that as long as the container has not started. Users shall see this, so
 * that it is returned as a text.
 */
async function openLog(
  client: KubeClient,
  { name = '', namespace = '' }: ResourceNode,
  query: messages.ApplicationPodLogsQuery,
  signal: AbortSignal,
): Promise<{ podName: string; stream: Readable } | string> {
  const { container, follow, previous, sinceSeconds = 0, sinceTime, tailLines = 0 } = query;
  try {
    const stream = await client.logs(namespace, name, {
      timestamps: true,
      signal,
      ...(container && { container }),
      ...(follow && { follow }),
      ...(previous && { previous }),
      ...(sinceSeconds > 0 && { sinceSeconds }),
      ...(sinceTime && { sinceTime }),
      ...(tailLines > 0 && { tailLines }),
    });
    // An error before the first read must not end the process.
    stream.on('error', () => undefined);
    return { podName: name, stream };
  } catch (error) {
    return errorMessage(error);
  }
}

const keyOf = ({
  group = '',
  kind = '',
  namespace = '',
  name = '',
}: Pick<ResourceNode, 'group' | 'kind' | 'namespace' | 'name'>): string =>
  keyText({ group, kind, namespace, name });

/** The pods that fit the query, or that belong to a resource that does. */
export function selectedPods(
  { nodes = [] }: Pick<ApplicationTree, 'nodes'>,
  query: Pick<messages.ApplicationPodLogsQuery, 'group' | 'kind' | 'namespace' | 'resourceName'>,
): ResourceNode[] {
  const fits = (wanted: string | undefined, value: string | undefined): boolean =>
    !wanted || wanted === (value ?? '');
  const children = Map.groupBy(
    nodes.flatMap((node) => (node.parentRefs ?? []).map((parent) => ({ parent: keyOf(parent), node }))),
    ({ parent }) => parent,
  );
  // A set yields what is added while it is read, and resources that own each other only once.
  const selected = new Set(
    nodes
      .filter(
        (node) =>
          fits(query.resourceName, node.name) &&
          fits(query.kind, node.kind) &&
          fits(query.group, node.group) &&
          fits(query.namespace, node.namespace),
      )
      .map(keyOf),
  );
  for (const key of selected) for (const { node } of children.get(key) ?? []) selected.add(keyOf(node));
  return nodes.filter(
    (node) => node.kind === 'Pod' && !node.group && Boolean(node.uid) && selected.has(keyOf(node)),
  );
}
