/** What a repo server measures. */
import type { GitOperation } from '../git/client.ts';
import { withoutPassword } from '../git/public-url.ts';
import type { MetricsRegistry } from '../metrics/registry.ts';

/** What the server asks an OCI registry for. */
export type OciOperation = 'extract' | 'resolve-revision' | 'digest-metadata' | 'get-tags' | 'test-repo';

/** Receives the measurements behind the `argocd_git_*`, `argocd_oci_*` and `argocd_repo_*` metrics of the original. */
export interface RepoMetrics {
  /** A request to a Git server starts. The result is called when it ends. */
  gitRequest(operation: GitOperation, repoUrl: string): () => void;
  /** A revision could not be found or fetched. */
  gitFailure(operation: 'fetch' | 'ls-remote', repoUrl: string, revision: string): void;
  /** A request to an OCI registry starts. The result is called when it ends. */
  ociRequest(operation: OciOperation, repoUrl: string): () => void;
  /** A request to an OCI registry failed. */
  ociFailure(operation: OciOperation, repoUrl: string, revision: string): void;
  /** A request that was not answered from the cache starts. The result is called when it ends. */
  pendingRequest(repoUrl: string): () => void;
  /** A request waited this long because of the limit for parallel work. */
  parallelismWait(milliseconds: number): void;
}

/** Drops all measurements. */
export const noMetrics: RepoMetrics = {
  gitRequest: () => () => {},
  gitFailure() {},
  ociRequest: () => () => {},
  ociFailure() {},
  pendingRequest: () => () => {},
  parallelismWait() {},
};

const REQUEST_BUCKETS = [0.1, 0.25, 0.5, 1, 2, 4, 10, 20];

/** The counters for failed requests; some have no label for the revision. */
const OCI_FAILURES: Readonly<Record<OciOperation, { name: string; what: string; hasRevision: boolean }>> = {
  extract: { name: 'extract', what: 'extract requests', hasRevision: true },
  'resolve-revision': { name: 'resolve_revision', what: 'resolve revision requests', hasRevision: true },
  'digest-metadata': { name: 'digest_metadata', what: 'digest metadata requests', hasRevision: true },
  'get-tags': { name: 'get_tags', what: 'get tags', hasRevision: false },
  'test-repo': { name: 'test_repo', what: 'test repo requests', hasRevision: false },
};

/** Adds the metrics of the original to a registry. */
export function repoMetrics(registry: MetricsRegistry): RepoMetrics {
  const failures = (name: string, help: string, hasRevision = true) =>
    registry.counter({ name, help, labels: hasRevision ? ['repo', 'revision'] : ['repo'] });
  const git = requestMetrics(registry, 'git', 'Git');
  const oci = requestMetrics(registry, 'oci', 'OCI');
  const gitFailures = {
    fetch: failures('argocd_git_fetch_fail_total', 'Number of git fetch requests failures by repo server'),
    'ls-remote': failures(
      'argocd_git_lsremote_fail_total',
      'Number of git ls-remote requests failures by repo server',
    ),
  };
  const ociFailures = Object.fromEntries(
    Object.entries(OCI_FAILURES).map(([operation, { name, what, hasRevision }]) => [
      operation,
      failures(`argocd_oci_${name}_fail_total`, `Number of OCI ${what} failures by repo server`, hasRevision),
    ]),
  );
  const pending = registry.gauge({
    name: 'argocd_repo_pending_request_total',
    help: 'Number of pending requests requiring repository lock',
    labels: ['repo'],
  });
  const waiting = registry.histogram(
    {
      name: 'argocd_repo_parallelism_wait_duration_seconds',
      help: 'Time spent waiting for the repo-server manifest generation parallelism semaphore. Observed on every acquire attempt, including those that fail (e.g. context canceled).',
      labels: [],
    },
    [...REQUEST_BUCKETS, 60, 120],
  );
  return {
    gitRequest: git,
    gitFailure: (operation, repoUrl, revision) =>
      gitFailures[operation].add([withoutPassword(repoUrl), revision]),
    ociRequest: oci,
    ociFailure: (operation, repoUrl, revision) =>
      ociFailures[operation]?.add(OCI_FAILURES[operation].hasRevision ? [repoUrl, revision] : [repoUrl]),
    pendingRequest(repoUrl) {
      const labels = [withoutPassword(repoUrl)];
      pending.add(labels, 1);
      return () => pending.add(labels, -1);
    },
    parallelismWait: (milliseconds) => waiting.observe([], milliseconds / 1000),
  };
}

/** Counts and measures requests to servers of one kind. */
function requestMetrics(registry: MetricsRegistry, kind: 'git' | 'oci', title: string) {
  const labels = ['repo', 'request_type'];
  const requests = registry.counter({
    name: `argocd_${kind}_request_total`,
    help: `Number of ${kind === 'git' ? kind : title} requests performed by repo server`,
    labels,
  });
  const seconds = registry.histogram(
    { name: `argocd_${kind}_request_duration_seconds`, help: `${title} requests duration seconds.`, labels },
    REQUEST_BUCKETS,
  );
  return (operation: string, repoUrl: string): (() => void) => {
    const start = performance.now();
    const values = [withoutPassword(repoUrl), operation];
    requests.add(values);
    return () => seconds.observe(values, (performance.now() - start) / 1000);
  };
}
