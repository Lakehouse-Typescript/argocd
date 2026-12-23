/** `argocd app history` */
import type { RevisionHistory } from '../../../api/types.ts';
import { onlyArgument } from '../../arguments.ts';
import { command } from '../../parser/command.ts';
import { text } from '../../parser/flags.ts';
import { timeText } from '../../time.ts';
import { appNameOf, getApp } from './common.ts';

/** `argocd app history` */
export const historyCommand = command({
  use: 'history APPNAME',
  short: 'Show application deployment history',
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Only show application deployment history in namespace' }),
    output: text({ short: 'o', usage: 'Output format. One of: wide|id', default: 'wide' }),
  },
  run: async (cli, args, flags) => {
    const argument = onlyArgument(cli, args);
    const client = await cli.connect();
    const app = await getApp(cli, client, appNameOf(argument, flags['app-namespace']));
    const history = app.status?.history ?? [];
    if (flags.output === 'id') {
      for (const { id = 0 } of history) cli.printLine(String(id));
      return;
    }
    const bySource = new Map<string, string[]>();
    for (const deployment of history)
      for (const { repoURL, revision } of sourcesOf(deployment)) {
        const row = `${deployment.id ?? 0}\t${timeText(deployment.deployedAt, cli.env)}\t${revision}`;
        bySource.set(repoURL, [...(bySource.get(repoURL) ?? []), row]);
      }
    const tables = [...bySource].map(([url, rows]) => [`SOURCE\t${url}`, 'ID\tDATE\tREVISION', ...rows]);
    // One table, so that the columns of all sources have the same width.
    cli.printTable(tables.flatMap((rows, index) => (index === 0 ? rows : ['', ...rows])));
  },
});

const COMMIT_LENGTH = 7;

/** The sources of a deployment with the revisions that were deployed. */
function sourcesOf({ source, sources, revision = '', revisions = [] }: RevisionHistory) {
  const isComplete = sources === undefined || sources.length === revisions.length;
  return (sources ?? [source ?? { repoURL: '' }]).map(({ repoURL = '', targetRevision = '' }, index) => {
    const commit = (sources === undefined ? revision : revisions[index]) ?? '';
    const isKnown = isComplete && commit.length >= COMMIT_LENGTH;
    return {
      repoURL,
      revision: isKnown ? `${targetRevision} (${commit.slice(0, COMMIT_LENGTH)})` : targetRevision,
    };
  });
}
