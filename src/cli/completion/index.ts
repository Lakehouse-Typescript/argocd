/** Completion of commands in a shell. */
import type { LazyCommand } from '../parser/command.ts';

/** The hidden commands that the scripts call. */
export const completeCommands: readonly LazyCommand[] = [
  {
    use: '__complete [command-line]',
    isHidden: true,
    load: async () => (await import('./complete.ts')).completeCommands.withDescriptions,
  },
  {
    use: '__completeNoDesc [command-line]',
    isHidden: true,
    load: async () => (await import('./complete.ts')).completeCommands.withoutDescriptions,
  },
];
