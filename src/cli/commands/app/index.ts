/** `argocd app`: everything about applications. */
import { clientKubeFlags } from '../../kube-flags.ts';
import { group } from '../../parser/command.ts';
import { actionsCommand } from './actions.ts';
import {
  addSourceCommand,
  createCommand,
  editCommand,
  patchCommand,
  removeSourceCommand,
  setCommand,
} from './change.ts';
import { confirmDeletionCommand, deleteCommand, terminateCommand } from './delete.ts';
import { diffCommand } from './diff.ts';
import { getResourceCommand } from './get-resource.ts';
import { historyCommand } from './history.ts';
import { manifestsCommand } from './manifests.ts';
import { getCommand, listCommand, logsCommand } from './read.ts';
import { deleteResourceCommand, patchResourceCommand, resourcesCommand } from './resources.ts';
import { rollbackCommand, syncCommand } from './sync.ts';
import { unsetCommand } from './unset.ts';
import { waitCommand } from './wait.ts';

/** `argocd app` */
export const appCommand = group({
  use: 'app',
  short: 'Manage applications',
  example: `  # List all the applications.
  argocd app list

  # Get the details of a application
  argocd app get my-app

  # Set an override parameter
  argocd app set my-app -p image.tag=v1.0.1`,
  flags: clientKubeFlags,
  commands: [
    createCommand,
    getCommand,
    diffCommand,
    setCommand,
    unsetCommand,
    syncCommand,
    historyCommand,
    rollbackCommand,
    listCommand,
    deleteCommand,
    waitCommand,
    manifestsCommand,
    terminateCommand,
    editCommand,
    patchCommand,
    getResourceCommand,
    patchResourceCommand,
    deleteResourceCommand,
    actionsCommand,
    resourcesCommand,
    logsCommand,
    addSourceCommand,
    removeSourceCommand,
    confirmDeletionCommand,
  ],
});
