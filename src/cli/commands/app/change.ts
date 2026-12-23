/** `argocd app create`, `set`, `edit`, `patch`, `add-source` and `remove-source`. */
import type { Application, ApplicationSpec } from '../../../api/types.ts';
import { hasMultipleSources, RESOURCES_FINALIZER, sourcesOf } from '../../../application/index.ts';
import { wrapError } from '../../../errors.ts';
import { equalJson, withoutEmpty } from '../../../json/index.ts';
import { Status, statusOf } from '../../../rpc/index.ts';
import { onlyArgument } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { editText } from '../../editor.ts';
import { GENERIC_ERROR } from '../../exit.ts';
import { MANIFEST_EXTENSIONS, parseEdited } from '../../manifest.ts';
import { typedJson, yamlOf } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { bool, int, text, texts } from '../../parser/flags.ts';
import {
  type AppName,
  appNameOf,
  appService,
  checkPosition,
  checkSourceChoice,
  chosenPosition,
  getApp,
} from './common.ts';
import { appFlags } from './flags.ts';
import { applySourceFlags } from './source-options.ts';
import { applySpecFlags, constructApps, setParameters } from './spec-options.ts';

/** `argocd app create` */
export const createCommand = command({
  use: 'create APPNAME',
  short: 'Create an application',
  example: `  # Create a directory app
  argocd app create guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path guestbook --dest-namespace default --dest-server https://kubernetes.default.svc --directory-recurse

  # Create a Jsonnet app
  argocd app create jsonnet-guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path jsonnet-guestbook --dest-namespace default --dest-server https://kubernetes.default.svc --jsonnet-ext-str replicas=2

  # Create a Helm app
  argocd app create helm-guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path helm-guestbook --dest-namespace default --dest-server https://kubernetes.default.svc --helm-set replicaCount=2

  # Create a Helm app from a Helm repo
  argocd app create nginx-ingress --repo https://charts.helm.sh/stable --helm-chart nginx-ingress --revision 1.24.3 --dest-namespace default --dest-server https://kubernetes.default.svc

  # Create a Kustomize app
  argocd app create kustomize-guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path kustomize-guestbook --dest-namespace default --dest-server https://kubernetes.default.svc --kustomize-image quay.io/argoprojlabs/argocd-e2e-container:0.1

  # Create a multi-source app from a manifest file
  argocd app create my-billing-app --file path/to/app.yaml

  # Create a multi-source app from stdin (e.g. templated manifests in CI); metadata.name in the manifest is used
  envsubst < app-template.yaml | argocd app create my-billing-app --file -

  # Create a app using a custom tool:
  argocd app create kasane --repo https://github.com/argoproj/argocd-example-apps.git --path plugins/kasane --dest-namespace default --dest-server https://kubernetes.default.svc --config-management-plugin kasane`,
  flags: {
    ...appFlags,
    annotations: texts({ usage: 'Set metadata annotations (e.g. example=value)' }),
    'app-namespace': text({ short: 'N', usage: 'Namespace where the application will be created in' }),
    file: text({
      short: 'f',
      usage: "Filename, URL, or '-' (stdin) for Kubernetes application manifest(s)",
      extensions: MANIFEST_EXTENSIONS,
    }),
    label: texts({ short: 'l', usage: 'Labels to apply to the app' }),
    name: text({ usage: 'A name for the app, ignored if a file is set (DEPRECATED)' }),
    'set-finalizer': bool({
      usage: 'Sets deletion finalizer on the application, application resources will be cascaded on deletion',
    }),
    upsert: bool({
      usage:
        'Allows to override application with the same name even if supplied application spec is different from existing spec',
    }),
  },
  run: async (cli, args, flags) => {
    const client = await cli.connect();
    const { file, name, label: labels, annotations, upsert, validate } = flags;
    const apps = await constructApps(cli, { file, name, labels, annotations, args });
    for (const application of apps) {
      const { metadata } = application;
      if (!metadata.name) return cli.exitWithHelp();
      if (flags['app-namespace'] !== '') metadata.namespace = flags['app-namespace'];
      if (flags['set-finalizer']) metadata.finalizers = [...(metadata.finalizers ?? []), RESOURCES_FINALIZER];
      const existing = await existingApp(cli, client, metadata.name);
      const request = { application, upsert, validate };
      const created = await appService(client).create(request, { signal: cli.signal });
      const action =
        existing === undefined
          ? 'created'
          : upsert && hasChanged(existing, created)
            ? 'updated'
            : 'unchanged';
      cli.printLine(`application '${created.metadata.name}' ${action}`);
    }
  },
});

/** Servers do not tell a missing application from a forbidden one. */
async function existingApp(cli: Cli, client: ApiClient, name: string): Promise<Application | undefined> {
  try {
    return await getApp(cli, client, { name });
  } catch (error) {
    const { code } = statusOf(error);
    if (code !== Status.NotFound && code !== Status.PermissionDenied) throw error;
    return undefined;
  }
}

function hasChanged(before: Application, after: Application): boolean {
  const relevant = ({ spec, metadata }: Application, project: string) => ({
    spec: { ...spec, project },
    ...withoutEmpty({
      labels: metadata.labels,
      annotations: metadata.annotations,
      finalizers: metadata.finalizers,
    }),
  });
  return !equalJson(relevant(before, before.spec.project || 'default'), relevant(after, after.spec.project));
}

async function updateSpec(
  cli: Cli,
  client: ApiClient,
  { name, appNamespace }: AppName,
  spec: ApplicationSpec,
  validate?: boolean,
): Promise<void> {
  const request = { name, appNamespace, spec, ...(validate !== undefined && { validate }) };
  await appService(client).updateSpec(request, { signal: cli.signal });
}

/** `argocd app set` */
export const setCommand = command({
  use: 'set APPNAME',
  short: 'Set application parameters',
  example: `  # Set application parameters for the application "my-app"
  argocd app set my-app --parameter key1=value1 --parameter key2=value2
  
  # Set and validate application parameters for "my-app"
  argocd app set my-app --parameter key1=value1 --parameter key2=value2 --validate
  
  # Set and override application parameters for a source at position 1 under spec.sources of app my-app. source-position starts at 1.
  argocd app set my-app --source-position 1 --repo https://github.com/argoproj/argocd-example-apps.git
  
  # Set and override application parameters for a source named "test" under spec.sources of app my-app.
  argocd app set my-app --source-name test --repo https://github.com/argoproj/argocd-example-apps.git
  
  # Set application parameters and specify the namespace
  argocd app set my-app --parameter key1=value1 --parameter key2=value2 --namespace my-namespace`,
  flags: {
    ...appFlags,
    'app-namespace': text({ short: 'N', usage: 'Set application parameters in namespace' }),
    'source-position': int({
      usage: 'Position of the source from the list of sources of the app. Counting starts at 1.',
      default: -1,
    }),
  },
  run: async (cli, args, flags) => {
    const name = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const client = await cli.connect();
    const app = await getApp(cli, client, name);
    const choice = { position: flags['source-position'], name: flags['source-name'] };
    const position = chosenPosition(cli, app, choice);
    checkPosition(cli, app, position);
    if ((await applySpecFlags(cli, app.spec, position)) === 0) {
      cli.log.error('Please set at least one option to update');
      cli.exitWithHelp();
    }
    setParameters(cli, app, flags.parameter, position);
    await updateSpec(cli, client, name, app.spec, flags.validate);
  },
});

/** `argocd app edit` */
export const editCommand = command({
  use: 'edit APPNAME',
  short: 'Edit application',
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Only edit application in namespace' }),
  },
  run: async (cli, args, flags) => {
    const name = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const client = await cli.connect();
    const { spec } = await getApp(cli, client, name);
    const text = yamlOf(typedJson('v1alpha1.ApplicationSpec', spec));
    await editText(cli, `${name.name}-edit.yaml`, text, async (edited) => {
      const changed = parseEdited('v1alpha1.ApplicationSpec', edited);
      try {
        // Like in the original, the server does not check the result.
        await updateSpec(cli, client, name, changed, false);
      } catch (error) {
        throw wrapError('failed to update application spec', error);
      }
    });
  },
});

/** `argocd app patch` */
export const patchCommand = command({
  use: 'patch APPNAME',
  short: 'Patch application',
  example: `  # Update an application's source path using json patch
  argocd app patch myapplication --patch='[{"op": "replace", "path": "/spec/source/path", "value": "newPath"}]' --type json

  # Update an application's repository target revision using merge patch
  argocd app patch myapplication --patch '{"spec": { "source": { "targetRevision": "master" } }}' --type merge`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Only patch application in namespace' }),
    patch: text({ usage: 'Patch body' }),
    type: text({ usage: 'The type of patch being provided; one of [json merge]', default: 'json' }),
  },
  run: async (cli, args, flags) => {
    const name = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const service = appService(await cli.connect());
    const request = { ...name, patch: flags.patch, patchType: flags.type };
    const app = await service.patch(request, { signal: cli.signal });
    cli.printLine(yamlOf(typedJson('v1alpha1.Application', app)));
  },
});

/** `argocd app add-source` */
export const addSourceCommand = command({
  use: 'add-source APPNAME',
  short: 'Adds a source to the list of sources in the application',
  example: `  # Append a source to the list of sources in the application
  argocd app add-source guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path guestbook --source-name guestbook`,
  flags: {
    ...appFlags,
    'app-namespace': text({
      short: 'N',
      usage: 'Namespace of the target application where the source will be appended',
    }),
  },
  run: async (cli, args, flags) => {
    const argument = onlyArgument(cli, args);
    const client = await cli.connect();
    const name = appNameOf(argument, flags['app-namespace']);
    const app = await getApp(cli, client, name);
    const { sources = [] } = app.spec;
    if (sources.length === 0)
      cli.fatal(
        `Cannot add source: application ${name.name} does not have spec.sources defined`,
        GENERIC_ERROR,
      );
    const source = { repoURL: '' };
    await applySourceFlags(cli, source);
    // Quirk of the original: parameters go to the source before the new one.
    const position = sourcesOf(app.spec).length;
    app.spec.sources = [...sources, source];
    setParameters(cli, app, flags.parameter, position);
    await updateSpec(cli, client, name, app.spec, flags.validate);
    cli.printLine(`Application '${app.metadata.name}' updated successfully`);
  },
});

/** `argocd app remove-source` */
export const removeSourceCommand = command({
  use: 'remove-source APPNAME',
  short: 'Remove a source from multiple sources application.',
  example: `  # Remove the source at position 1 from application's sources. Counting starts at 1.
  argocd app remove-source myapplication --source-position 1

  # Remove the source named "test" from application's sources.
  argocd app remove-source myapplication --source-name test`,
  flags: {
    'app-namespace': text({
      short: 'N',
      usage: 'Namespace of the target application where the source will be appended',
    }),
    'source-name': text({ usage: 'Name of the source from the list of sources of the app.' }),
    'source-position': int({
      usage: 'Position of the source from the list of sources of the app. Counting starts at 1.',
      default: -1,
    }),
  },
  run: async (cli, args, flags) => {
    const argument = onlyArgument(cli, args);
    const choice = { position: flags['source-position'], name: flags['source-name'] };
    if (choice.name === '' && choice.position <= 0)
      cli.fatal('Value of source-position must be greater than 0', GENERIC_ERROR);
    const client = await cli.connect();
    const name = appNameOf(argument, flags['app-namespace']);
    const app = await getApp(cli, client, name);
    checkSourceChoice(cli, choice);
    const position = chosenPosition(cli, app, choice);
    const { length } = sourcesOf(app.spec);
    if (!hasMultipleSources(app.spec))
      cli.fatal('Application does not have multiple sources configured', GENERIC_ERROR);
    if (length === 1) cli.fatal('Cannot remove the only source remaining in the app', GENERIC_ERROR);
    if (length < position) cli.fatal(`Application does not have source at ${position}\n`, GENERIC_ERROR);
    app.spec.sources = sourcesOf(app.spec).toSpliced(position - 1, 1);
    if (!(await cli.confirm('Are you sure you want to delete the source? [y/n]'))) {
      cli.printLine('The command to delete the source was cancelled');
      return;
    }
    await updateSpec(cli, client, name, app.spec);
    cli.printLine(`Application '${app.metadata.name}' updated successfully`);
  },
});
