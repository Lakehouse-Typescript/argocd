/** `argocd admin app`: manifests of applications, and the outcome of comparing them. */

import { RESOURCES_FINALIZER } from '../../../application/index.ts';
import { ArgoError } from '../../../errors.ts';
import { compareStrings } from '../../../json/index.ts';
import type { Cli } from '../../cli.ts';
import { showDifference } from '../../editor.ts';
import { type KubeAccess, openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { MANIFEST_EXTENSIONS } from '../../manifest.ts';
import { manifestOf, manifestText, printManifests } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { bool, duration, type FlagValues, text, texts } from '../../parser/flags.ts';
import { appFlags } from '../app/flags.ts';
import { constructApps } from '../app/spec-options.ts';
import { helpGroup, listApplications, replaceManifest, writeUserFile } from './common.ts';
import { type AppResult, readResults, resultObject, resultsText } from './reconcile-results.ts';

const generateCommand = command({
  use: 'generate-spec APPNAME',
  short: 'Generate declarative config for an application',
  example: `
	# Generate declarative config for a directory app
	argocd admin app generate-spec guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path guestbook --dest-namespace default --dest-server https://kubernetes.default.svc --directory-recurse

	# Generate declarative config for a Jsonnet app
	argocd admin app generate-spec jsonnet-guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path jsonnet-guestbook --dest-namespace default --dest-server https://kubernetes.default.svc --jsonnet-ext-str replicas=2

	# Generate declarative config for a Helm app
	argocd admin app generate-spec helm-guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path helm-guestbook --dest-namespace default --dest-server https://kubernetes.default.svc --helm-set replicaCount=2

	# Generate declarative config for a Helm app from a Helm repo
	argocd admin app generate-spec nginx-ingress --repo https://charts.helm.sh/stable --helm-chart nginx-ingress --revision 1.24.3 --dest-namespace default --dest-server https://kubernetes.default.svc

	# Generate declarative config for a Kustomize app
	argocd admin app generate-spec kustomize-guestbook --repo https://github.com/argoproj/argocd-example-apps.git --path kustomize-guestbook --dest-namespace default --dest-server https://kubernetes.default.svc --kustomize-image quay.io/argoprojlabs/argocd-e2e-container:0.1

	# Generate declarative config for a app using a custom tool:
	argocd admin app generate-spec kasane --repo https://github.com/argoproj/argocd-example-apps.git --path plugins/kasane --dest-namespace default --dest-server https://kubernetes.default.svc --config-management-plugin kasane
`,
  flags: {
    ...appFlags,
    annotations: texts({ usage: 'Set metadata annotations (e.g. example=value)' }),
    file: text({
      short: 'f',
      usage: 'Filename or URL to Kubernetes manifests for the app',
      extensions: MANIFEST_EXTENSIONS,
    }),
    inline: bool({
      short: 'i',
      usage: 'If set then generated resource is written back to the file specified in --file flag',
    }),
    label: texts({ short: 'l', usage: 'Labels to apply to the app' }),
    name: text({ usage: 'A name for the app, ignored if a file is set (DEPRECATED)' }),
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml', default: 'yaml' }),
    'set-finalizer': bool({
      usage: 'Sets deletion finalizer on the application, application resources will be cascaded on deletion',
    }),
  },
  run: async (cli, args, flags) => {
    const { file, name, label: labels, annotations, inline, output } = flags;
    const [app, ...others] = await constructApps(cli, { file, name, labels, annotations, args });
    if (others.length > 0)
      throw new ArgoError(
        'INVALID_ARGUMENT',
        'failed to generate spec, more than one application is not supported',
      );
    if (!app?.metadata.name) return cli.exitWithHelp();
    if (flags['set-finalizer'])
      app.metadata.finalizers = [...(app.metadata.finalizers ?? []), RESOURCES_FINALIZER];
    const manifest = manifestOf('Application', app);
    if (inline) await replaceManifest(cli, file, manifestText([manifest], output));
    else printManifests(cli, [manifest], output);
  },
});

const reconcileFlags = {
  'ignore-normalizer-jq-execution-timeout': duration({
    usage: 'Set ignore normalizer JQ execution timeout',
    default: 1_000_000_000n,
  }),
  l: text({ usage: 'Label selector' }),
  o: text({ usage: 'Output format (yaml|json)', default: 'yaml' }),
  refresh: bool({ usage: 'If set to true then recalculates apps reconciliation' }),
  'repo-server': text({ usage: 'Repo server address.' }),
  'server-side-diff': bool({
    usage: 'If set to "true" will use server-side diff while comparing resources. Default ("false")',
  }),
};

const reconcileCommand = command({
  use: 'get-reconcile-results PATH',
  short: 'Reconcile all applications and stores reconciliation summary in the specified file.',
  persistentFlags: kubeFlags,
  flags: reconcileFlags,
  run: async (cli, args, flags) => {
    const [path] = args;
    if (path === undefined || args.length > 1) return cli.exitWithHelp();
    const access = openKube(cli);
    const results = flags.refresh ? await reconcile(cli, access, flags) : await stored(cli, access, flags.l);
    await writeUserFile(cli, path, resultsText(results, flags.o));
  },
});

/** What the controller found out last. */
async function stored(cli: Cli, access: KubeAccess, labelSelector: string): Promise<AppResult[]> {
  const apps = await listApplications(cli, access, labelSelector);
  return apps.map(({ metadata: { name = '' }, status }) => ({
    name,
    health: status?.health?.status ?? '',
    sync: status?.sync,
    conditions: status?.conditions,
  }));
}

/** Compares all applications again. Loads the code for it only when it is needed. */
async function reconcile(
  cli: Cli,
  access: KubeAccess,
  flags: FlagValues<typeof reconcileFlags>,
): Promise<AppResult[]> {
  const { reconcileApplications } = await import('./reconcile.ts');
  return reconcileApplications(cli, access, {
    repoServer: flags['repo-server'],
    labelSelector: flags.l,
    serverSideDiff: flags['server-side-diff'],
    jqTimeout: flags['ignore-normalizer-jq-execution-timeout'],
  });
}

const diffCommand = command({
  use: 'diff-reconcile-results PATH1 PATH2',
  short: 'Compare results of two reconciliations and print diff.',
  flags: {},
  run: async (cli, args) => {
    const [firstPath, secondPath] = args;
    if (firstPath === undefined || secondPath === undefined || args.length > 2) return cli.exitWithHelp();
    const [first, second] = [await readResults(cli, firstPath), await readResults(cli, secondPath)];
    const names = [...new Set([...first.keys(), ...second.keys()])].sort(compareStrings);
    const objectOf = (result: AppResult | undefined) => result && resultObject(result);
    for (const name of names) {
      cli.printLine(name);
      await showDifference(cli, name, objectOf(first.get(name)), objectOf(second.get(name)));
    }
  },
});

/** `argocd admin app` */
export const appCommand = helpGroup({
  use: 'app',
  short: 'Manage applications configuration',
  example: `
# Compare results of two reconciliations and print diff
argocd admin app diff-reconcile-results APPNAME [flags]

# Generate declarative config for an application
argocd admin app generate-spec APPNAME

# Reconcile all applications and store reconciliation summary in the specified file
argocd admin app get-reconcile-results APPNAME
`,
  flags: {},
  commands: [generateCommand, reconcileCommand, diffCommand],
});
