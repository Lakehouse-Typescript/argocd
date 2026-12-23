/** `argocd app delete`, `terminate-op` and `confirm-deletion`. */

import { timestamp } from '../../../duration.ts';
import { DELETION_APPROVED_ANNOTATION } from '../../../sync/annotations.ts';
import { onlyArgument } from '../../arguments.ts';
import type { Cli } from '../../cli.ts';
import { type ApiClient, watchForever } from '../../client.ts';
import { command } from '../../parser/command.ts';
import { bool, text } from '../../parser/flags.ts';
import { type AppName, appNameOf, appNamesBySelector, appService, getApp } from './common.ts';

/** `argocd app delete` */
export const deleteCommand = command({
  use: 'delete APPNAME',
  short: 'Delete an application',
  example: `  # Delete an app
  argocd app delete my-app

  # Delete multiple apps
  argocd app delete my-app other-app

  # Delete apps by label
  argocd app delete -l app.kubernetes.io/instance=my-app
  argocd app delete -l app.kubernetes.io/instance!=my-app
  argocd app delete -l app.kubernetes.io/instance
  argocd app delete -l '!app.kubernetes.io/instance'
  argocd app delete -l 'app.kubernetes.io/instance notin (my-app,other-app)'`,
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Namespace where the application will be deleted from' }),
    cascade: bool({ usage: 'Perform a cascaded deletion of all application resources', default: true }),
    'propagation-policy': text({
      short: 'p',
      usage:
        "Specify propagation policy for deletion of application's resources. One of: foreground|background",
      default: 'foreground',
    }),
    selector: text({
      short: 'l',
      usage:
        "Delete all apps with matching label. Supports '=', '==', '!=', in, notin, exists & not exists. Matching apps must satisfy all of the specified label constraints.",
    }),
    wait: bool({ usage: 'Wait until deletion of the application(s) completes' }),
    yes: bool({
      short: 'y',
      usage: 'Turn off prompting to confirm cascaded deletion of application resources',
    }),
  },
  run: async (cli, args, flags) => {
    if (args.length === 0 && flags.selector === '') cli.exitWithHelp();
    const client = await cli.connect();
    const found = await appNamesBySelector(cli, client, flags.selector);
    const names = found.length > 0 ? found : args;
    const mustAsk = flags.cascade && cli.io.isOutputTerminal && !flags.yes;
    let isForAll = false;
    for (const name of names) {
      const start = `Are you sure you want to delete '${name}' and all its resources?`;
      let isConfirmed = true;
      if (!isForAll)
        ({ isConfirmed, isForAll } = await cli.confirmEach(
          {
            one: `${start} [y/n] `,
            many: `${start} [y/n/a] where 'a' is to delete all specified apps and their resources without prompting `,
          },
          names.length,
          mustAsk,
        ));
      if (!isConfirmed) {
        cli.printLine(`The command to delete '${name}' was cancelled.`);
        continue;
      }
      const app = appNameOf(name, flags['app-namespace']);
      const request = {
        ...app,
        ...(cli.isSet('cascade') && { cascade: flags.cascade }),
        ...(cli.isSet('propagation-policy') && { propagationPolicy: flags['propagation-policy'] }),
      };
      await appService(client).delete(request, { signal: cli.signal });
      if (flags.wait) await waitForDeletion(cli, client, appNameOf(name));
      cli.printLine(`application '${name}' deleted`);
    }
  },
});

async function waitForDeletion(cli: Cli, client: ApiClient, app: AppName): Promise<void> {
  const query = { ...app, resourceVersion: '' };
  const events = watchForever(() => appService(client).watch(query, { signal: cli.signal }), cli.signal);
  for await (const { type } of events) if (type === 'DELETED') return;
}

/** `argocd app terminate-op` */
export const terminateCommand = command({
  use: 'terminate-op APPNAME',
  short: 'Terminate running operation of an application',
  flags: {
    'app-namespace': text({ short: 'N', usage: 'Namespace of the application' }),
  },
  run: async (cli, args, flags) => {
    const app = appNameOf(onlyArgument(cli, args), flags['app-namespace']);
    const client = await cli.connect();
    await appService(client).terminateOperation(app, { signal: cli.signal });
    cli.printLine(`Application '${app.name}' operation terminating`);
  },
});

/** `argocd app confirm-deletion` */
export const confirmDeletionCommand = command({
  use: 'confirm-deletion APPNAME',
  short: 'Confirms deletion/pruning of an application resources',
  flags: {
    'app-namespace': text({
      short: 'N',
      usage: 'Namespace of the target application where the source will be appended',
    }),
  },
  run: async (cli, args, flags) => {
    const argument = onlyArgument(cli, args);
    const client = await cli.connect();
    const app = await getApp(cli, client, appNameOf(argument, flags['app-namespace']));
    const { metadata, spec } = app;
    metadata.annotations = { ...metadata.annotations, [DELETION_APPROVED_ANNOTATION]: timestamp() };
    const request = { application: app, validate: false, project: spec.project };
    await appService(client).update(request, { signal: cli.signal });
    cli.printLine(`Application '${metadata.name}' updated successfully`);
  },
});
