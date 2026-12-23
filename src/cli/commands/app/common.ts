/** What the commands for applications share. */
import type { Application } from '../../../api/types.ts';
import { hasMultipleSources, qualifiedName, sourcesOf } from '../../../application/index.ts';
import type { messages } from '../../../rpc/index.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { GENERIC_ERROR } from '../../exit.ts';
import { int, text } from '../../parser/flags.ts';
import { splitAppName } from './spec-options.ts';

/** The methods for applications. */
export const appService = (client: ApiClient) => client.service('application.ApplicationService');

/** How requests name an application. */
export interface AppName {
  readonly name: string;
  readonly appNamespace: string;
}

/** Reads `name` or `namespace/name`; `namespace` is the default. */
export function appNameOf(argument: string, namespace = ''): AppName {
  const parts = splitAppName(argument);
  return { name: parts.name, appNamespace: argument.includes('/') ? parts.namespace : namespace };
}

/** Adds the namespace to a name that has none. */
export const withNamespace = (name: string, namespace: string): string =>
  namespace !== '' && !name.includes('/') ? `${namespace}/${name}` : name;

/** Gets an application. */
export const getApp = (cli: Cli, client: ApiClient, query: messages.ApplicationQuery): Promise<Application> =>
  appService(client).get(query, { signal: cli.signal });

/** The names of the applications that match a selector. Throws when there are none. */
export async function appNamesBySelector(cli: Cli, client: ApiClient, selector: string): Promise<string[]> {
  if (selector === '') return [];
  const { items } = await appService(client).list({ selector }, { signal: cli.signal });
  if (!items?.length) cli.fatal(`no apps match selector ${selector}`, GENERIC_ERROR);
  return items.map(qualifiedName);
}

/** The flags that choose one of several sources. */
export const sourceFlags = {
  'source-position': int({
    usage: 'Position of the source from the list of sources of the app. Counting starts at 1.',
    default: -1,
  }),
  'source-name': text({ usage: 'Name of the source from the list of sources of the app.' }),
};

/** Which source the user means. */
export interface SourceChoice {
  readonly position: number;
  readonly name: string;
}

/** Fails when the user gives both the name and the position of a source. */
export function checkSourceChoice(cli: Cli, { position, name }: SourceChoice): void {
  if (name !== '' && position !== -1)
    cli.fatal('Only one of source-position and source-name can be specified.', GENERIC_ERROR);
}

/** The position of the source with a name, counted from 1. */
export function positionOf(cli: Cli, app: Application, name: string): number {
  const index = (app.spec.sources ?? []).findLastIndex((source) => source.name === name);
  return index < 0 ? cli.fatal(`Unknown source name '${name}'`) : index + 1;
}

/** The position of the source that the user means. It can be -1 for an application with one source. */
export function chosenPosition(cli: Cli, app: Application, choice: SourceChoice): number {
  checkSourceChoice(cli, choice);
  return choice.name === '' ? choice.position : positionOf(cli, app, choice.name);
}

/** Fails when an application has several sources and none is at the position. */
export function checkPosition(cli: Cli, app: Application, position: number): void {
  if (!hasMultipleSources(app.spec)) return;
  if (position <= 0)
    cli.fatal(
      'Source position should be specified and must be greater than 0 for applications with multiple sources',
      GENERIC_ERROR,
    );
  if (sourcesOf(app.spec).length < position)
    cli.fatal('Source position should be less than the number of sources in the application', GENERIC_ERROR);
}

/** Revisions for some of the sources of an application. */
export interface SourceRevisions {
  readonly revisions: readonly string[];
  readonly positions: readonly number[];
  readonly names: readonly string[];
}

/** Checks that there is a revision for every source. */
export function checkRevisions(cli: Cli, { revisions, positions, names }: SourceRevisions, status = 1): void {
  if (names.length > 0 && positions.length > 0)
    cli.fatal('Only one of source-positions and source-names can be specified.', status);
  const checkLength = (flag: string, { length }: readonly unknown[]): void => {
    if (length > 0 && revisions.length !== length)
      cli.fatal(
        `While using --revisions and --${flag}, length of values for both flags should be same.`,
        status,
      );
  };
  checkLength('source-positions', positions);
  checkLength('source-names', names);
  if (positions.some((position) => position <= 0))
    cli.fatal('source-position cannot be less than or equal to 0, Counting starts at 1');
}
