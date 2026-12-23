/** `argocd admin dashboard`: the web page without a server in the cluster. */

import { once } from 'node:events';
import { wrapError } from '../../../errors.ts';
import { startServer } from '../../core.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { command } from '../../parser/command.ts';
import { int, text } from '../../parser/flags.ts';

/** `argocd admin dashboard` */
export const dashboardCommand = command({
  use: 'dashboard',
  short: 'Starts Argo CD Web UI locally',
  example: `# Start the Argo CD Web UI locally on the default port and address
$ argocd admin dashboard

# Start the Argo CD Web UI locally on a custom port and address
$ argocd admin dashboard --port 8080 --address 127.0.0.1

# Start the Argo CD Web UI with GZip compression
$ argocd admin dashboard --redis-compress gzip
  `,
  flags: {
    ...kubeFlags,
    address: text({ usage: 'Listen on given address', default: 'localhost' }),
    port: int({ usage: 'Listen on given port', default: 8080 }),
  },
  run: async (cli, _args, flags) => {
    const { address, port } = flags;
    cli.printNote('starting dashboard');
    try {
      await startServer(cli, { address, port });
    } catch (error) {
      throw wrapError('could not start dashboard', error);
    }
    cli.printLine(`Argo CD UI is available at http://${address}:${port}`);
    if (!cli.signal.aborted) await once(cli.signal, 'abort');
    await cli.close();
    cli.printNote('clean shutdown');
  },
});
