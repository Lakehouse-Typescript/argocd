/** `argocd app unset`: takes settings out of a source. */
import type { ApplicationSource } from '../../../api/types.ts';
import { onlyArgument } from '../../arguments.ts';
import { command } from '../../parser/command.ts';
import { bool, type FlagValues, int, text, texts } from '../../parser/flags.ts';
import { appNameOf, appService, checkPosition, checkSourceChoice, chosenPosition, getApp } from './common.ts';
import { sameImage } from './source-options.ts';
import { sourceAt } from './spec-options.ts';

const unsetFlags = {
  'app-namespace': text({ short: 'N', usage: 'Unset application parameters in namespace' }),
  'ignore-missing-components': bool({
    usage: 'Unset the kustomize ignore-missing-components option (revert to false)',
  }),
  'ignore-missing-value-files': bool({
    usage: 'Unset the helm ignore-missing-value-files option (revert to false)',
  }),
  'kustomize-image': texts({
    usage: 'Kustomize images name (e.g. --kustomize-image node --kustomize-image mysql)',
  }),
  'kustomize-namespace': bool({ usage: 'Kustomize namespace' }),
  'kustomize-replica': texts({
    usage:
      'Kustomize replicas name (e.g. --kustomize-replica my-deployment --kustomize-replica my-statefulset)',
  }),
  'kustomize-version': bool({ usage: 'Kustomize version' }),
  nameprefix: bool({ usage: 'Kustomize nameprefix' }),
  namesuffix: bool({ usage: 'Kustomize namesuffix' }),
  parameter: texts({ short: 'p', usage: 'Unset a parameter override (e.g. -p guestbook=image)' }),
  'pass-credentials': bool({ usage: 'Unset passCredentials' }),
  'plugin-env': texts({ usage: 'Unset plugin env variables (e.g --plugin-env name)' }),
  ref: bool({ usage: 'Unset ref on the source' }),
  'source-name': text({ usage: 'Name of the source from the list of sources of the app.' }),
  'source-position': int({
    usage: 'Position of the source from the list of sources of the app. Counting starts at 1.',
    default: -1,
  }),
  values: texts({ usage: 'Unset one or more Helm values files' }),
  'values-literal': bool({ usage: 'Unset literal Helm values block' }),
};

/** What to take out. */
export type UnsetOptions = Omit<
  FlagValues<typeof unsetFlags>,
  'app-namespace' | 'source-position' | 'source-name'
>;

/** `argocd app unset` */
export const unsetCommand = command({
  use: 'unset APPNAME parameters',
  short: 'Unset application parameters',
  example: `  # Unset kustomize override kustomize image
  argocd app unset my-app --kustomize-image=alpine

  # Unset kustomize override suffix
  argocd app unset my-app --namesuffix

  # Unset kustomize override suffix for source at position 1 under spec.sources of app my-app. source-position starts at 1.
  argocd app unset my-app --source-position 1 --namesuffix

  # Unset kustomize override suffix for source named "test" under spec.sources of app my-app.
  argocd app unset my-app --source-name test --namesuffix

  # Unset parameter override
  argocd app unset my-app -p COMPONENT=PARAM`,
  flags: {
    ...unsetFlags,
  },
  run: async (cli, args, flags) => {
    const argument = onlyArgument(cli, args);
    const choice = { position: flags['source-position'], name: flags['source-name'] };
    checkSourceChoice(cli, choice);
    const name = appNameOf(argument, flags['app-namespace']);
    const client = await cli.connect();
    const app = await getApp(cli, client, name);
    const { spec } = app;
    const position = chosenPosition(cli, app, choice);
    checkPosition(cli, app, position);
    const source = sourceAt(spec, position) ?? { repoURL: '' };
    const outcome = unsetFields(source, flags);
    if (outcome === 'nothing-asked') cli.exitWithHelp();
    if (outcome === 'unchanged') return;
    if (spec.sourceHydrator) spec.source = source;
    if (!(await cli.confirm('Are you sure you want to unset the parameters? [y/n]'))) {
      cli.printLine('The command to unset the parameters has been cancelled.');
      return;
    }
    await appService(client).updateSpec({ ...name, spec, validate: false }, { signal: cli.signal });
  },
});

type Fields<T> = readonly (readonly [flag: keyof UnsetOptions, field: keyof T])[];

const KUSTOMIZE_FIELDS: Fields<NonNullable<ApplicationSource['kustomize']>> = [
  ['nameprefix', 'namePrefix'],
  ['namesuffix', 'nameSuffix'],
  ['kustomize-version', 'version'],
  ['kustomize-namespace', 'namespace'],
  ['ignore-missing-components', 'ignoreMissingComponents'],
];

const HELM_FIELDS: Fields<NonNullable<ApplicationSource['helm']>> = [
  ['ignore-missing-value-files', 'ignoreMissingValueFiles'],
  ['pass-credentials', 'passCredentials'],
];

/**
 * Takes the fields out that the flags name. `nothing-asked` when no flag fits a tool that the source has settings
 * for.
 */
export function unsetFields(
  source: ApplicationSource,
  options: UnsetOptions,
): 'changed' | 'unchanged' | 'nothing-asked' {
  const { kustomize, helm, plugin } = source;
  const isRefUnset = options.ref && Boolean(source.ref);
  let isChanged = isRefUnset;
  if (isRefUnset) delete source.ref;
  const early = (): 'changed' | 'nothing-asked' => (isRefUnset ? 'changed' : 'nothing-asked');

  /** Removes fields that are set and whose flag is given. */
  const removeFields = <T extends object>(object: T, fields: Fields<T>): void => {
    for (const [flag, field] of fields)
      if (options[flag] === true && object[field]) {
        delete object[field];
        isChanged = true;
      }
  };
  /** Removes the first item for every wanted one. */
  const without = <T>(items: T[] | undefined, matches: ((item: T) => boolean)[]): T[] => {
    let left = items ?? [];
    for (const isMatch of matches) {
      const index = left.findIndex(isMatch);
      if (index < 0) continue;
      left = left.toSpliced(index, 1);
      isChanged = true;
    }
    return left;
  };

  if (kustomize) {
    const { 'kustomize-image': images, 'kustomize-replica': replicas } = options;
    if (KUSTOMIZE_FIELDS.every(([flag]) => options[flag] !== true) && images.length + replicas.length === 0)
      return early();
    removeFields(kustomize, KUSTOMIZE_FIELDS);
    if (kustomize.images)
      kustomize.images = without(
        kustomize.images,
        images.map((image) => (other) => sameImage(image, other)),
      );
    if (kustomize.replicas)
      kustomize.replicas = without(
        kustomize.replicas,
        replicas.map((name) => (other) => other.name === name),
      );
  }
  if (helm) {
    const { parameter: parameters, values: files, 'values-literal': isLiteral } = options;
    if (
      HELM_FIELDS.every(([flag]) => options[flag] !== true) &&
      parameters.length + files.length === 0 &&
      !isLiteral
    )
      return early();
    if (helm.parameters)
      helm.parameters = without(
        helm.parameters,
        parameters.map((name) => (other) => other.name === name),
      );
    if (isLiteral && (helm.values || helm.valuesObject)) {
      delete helm.values;
      delete helm.valuesObject;
      isChanged = true;
    }
    if (helm.valueFiles)
      helm.valueFiles = without(
        helm.valueFiles,
        files.map((file) => (other) => other === file),
      );
    removeFields(helm, HELM_FIELDS);
  }
  if (plugin) {
    // Quirk of the original: without this flag, no other change to a source with a plugin is saved.
    if (options['plugin-env'].length === 0) return isRefUnset ? 'unchanged' : 'nothing-asked';
    if (plugin.env)
      plugin.env = without(
        plugin.env,
        options['plugin-env'].map((name) => (other) => other.name === name),
      );
  }
  return isChanged ? 'changed' : 'unchanged';
}
