/** Compares all applications with their sources and the clusters, as the controller does, but changes nothing. */
import type { Application, AppProject } from '../../../api/types.ts';
import { mergeConditions, sourcesOf } from '../../../application/index.ts';
import { cacheOptionsFromEnv, openCache } from '../../../cache/index.ts';
import { IN_CLUSTER_SERVER } from '../../../cluster/config.ts';
import { ClusterLiveState } from '../../../cluster/live-state.ts';
import { EVALUATED_CONDITIONS, StateComparer } from '../../../controller/compare.ts';
import type { LiveState } from '../../../controller/ports.ts';
import { timestamp } from '../../../duration.ts';
import { ArgoError, withContext } from '../../../errors.ts';
import { customHealthChecks } from '../../../health/custom.ts';
import { compareStrings } from '../../../json/index.ts';
import { labelsOf, nameOf } from '../../../kube/types.ts';
import { milliseconds } from '../../../programs/flags.ts';
import { connectRepoServer } from '../../../repo/remote.ts';
import { PROJECTS } from '../../../server/resource-types.ts';
import type { Cli } from '../../cli.ts';
import type { KubeAccess } from '../../kube.ts';
import { forwardToService } from '../../port-forward.ts';
import { listApplications, listObjects, openDatabase, SERVICES } from './common.ts';
import type { AppResult } from './reconcile-results.ts';

/** What the flags say about the comparison. */
export interface ReconcileOptions {
  /** Address of the repo server; empty to reach the one in the cluster. */
  readonly repoServer: string;
  readonly labelSelector: string;
  readonly serverSideDiff: boolean;
  /** In nanoseconds. */
  readonly jqTimeout: bigint;
}

/** Compares the selected applications one after the other. */
export async function reconcileApplications(
  cli: Cli,
  access: KubeAccess,
  options: ReconcileOptions,
): Promise<AppResult[]> {
  const { client, namespace } = access;
  const { signal, log: logger } = cli;
  const address = options.repoServer || (await forwardToRepoServer(cli, access));
  const repoService = cli.use(
    connectRepoServer({ address, tls: { rejectUnauthorized: false }, timeoutMs: REPO_SERVER_TIMEOUT }),
  );
  const { settings, database } = await openDatabase(cli, access);
  const projects = new Map(
    (await listObjects(client, PROJECTS, { namespace, signal })).map((project) => [
      nameOf(project),
      project as Partial<AppProject> as AppProject,
    ]),
  );
  const { appState } = cli.use(
    await openCache({ ...cacheOptionsFromEnv(cli.env, logger), redis: undefined }, { logger }),
  );
  const comparer = new StateComparer({
    settings,
    database,
    liveState: liveStateFor(cli, access, settings),
    repoService,
    cache: appState,
    namespace,
    logger,
    serverSideDiff: options.serverSideDiff,
    jqTimeoutMs: milliseconds(options.jqTimeout),
  });

  const apps = await listApplications(cli, access, options.labelSelector);
  const serverOf = ({ spec }: Application): string => spec.destination.server ?? '';
  apps.sort((a, b) => compareStrings(serverOf(a), serverOf(b)));
  const results: AppResult[] = [];
  let previous = '';
  for (const application of apps) {
    const { spec, metadata } = application;
    const { server } = await withContext(
      'error getting destination cluster',
      database.getDestinationCluster(spec.destination),
    );
    if (server !== previous) cli.printLine(`Reconciling apps of ${server}`);
    previous = server;
    const { name = '' } = metadata;
    cli.printLine(name);
    const project = projects.get(spec.project);
    if (project === undefined)
      throw new ArgoError(
        'NOT_FOUND',
        `error getting namespaced project: appproject.argoproj.io "${spec.project}" not found`,
      );
    const sources = sourcesOf(spec);
    const comparison = await withContext(
      'error comparing app states',
      comparer.compare({
        application,
        project,
        sources,
        revisions: sources.map(({ targetRevision = '' }) => targetRevision),
        isMultiSource: (spec.sources?.length ?? 0) > 0,
        signal,
      }),
    );
    if (comparison === undefined)
      throw new ArgoError('UNAVAILABLE', 'error comparing app states: failed to get repo objects');
    const { health, syncStatus: sync, conditions: found } = comparison;
    const known = application.status?.conditions ?? [];
    const conditions = mergeConditions(known, found, EVALUATED_CONDITIONS, timestamp());
    results.push({ name, health: health.status, sync, conditions });
  }
  return results;
}

const REPO_SERVER_TIMEOUT = 60_000;
const REPO_SERVER_PORT = 8081;

async function forwardToRepoServer(cli: Cli, access: KubeAccess): Promise<string> {
  cli.printLine('Repo server is not provided, trying to port-forward to argocd-repo-server pod.');
  const { client, namespace } = access;
  const labelSelector = 'app.kubernetes.io/component=repo-server';
  const [service] = await listObjects(client, SERVICES, { namespace, labelSelector, signal: cli.signal });
  const name = labelsOf(service ?? {})['app.kubernetes.io/name'] || cli.options['repo-server-name'];
  return forwardToService(cli, access, { names: [name], port: REPO_SERVER_PORT });
}

/** The live state of the clusters. This program does not run in the cluster of Argo CD, so it takes the kubeconfig. */
function liveStateFor(
  cli: Cli,
  { connection, namespace }: KubeAccess,
  settings: ConstructorParameters<typeof ClusterLiveState>[0]['settings'],
): LiveState {
  const live = cli.use(
    new ClusterLiveState({ settings, namespace, healthOverride: customHealthChecks, logger: cli.log }),
  );
  return {
    getCluster: (cluster, signal) =>
      live.getCluster(cluster.server === IN_CLUSTER_SERVER ? { ...cluster, ...connection } : cluster, signal),
  };
}
