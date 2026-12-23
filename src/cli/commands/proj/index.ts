/** `argocd proj`: everything about projects. */
import { clientKubeFlags } from '../../kube-flags.ts';
import { group } from '../../parser/command.ts';
import { createCommand, deleteCommand, editCommand, getCommand, listCommand, setCommand } from './basic.ts';
import { listChangeCommands } from './lists.ts';
import { resourceCommands } from './resources.ts';
import { roleCommand } from './roles.ts';
import { sourceIntegrityCommand } from './source-integrity.ts';
import { windowsCommand } from './windows.ts';

/** `argocd proj` */
export const projectCommand = group({
  use: 'proj',
  aliases: ['project'],
  short: 'Manage projects',
  example: `  # List all available projects
  argocd proj list
  
  # Create a new project with name PROJECT
  argocd proj create PROJECT
  
  # Delete the project with name PROJECT
  argocd proj delete PROJECT
  
  # Edit the information on project with name PROJECT
  argocd proj edit PROJECT`,
  flags: {
    ...clientKubeFlags,
  },
  commands: [
    roleCommand,
    createCommand,
    getCommand,
    deleteCommand,
    listCommand,
    setCommand,
    editCommand,
    ...listChangeCommands,
    ...resourceCommands,
    windowsCommand,
    sourceIntegrityCommand,
  ],
});
