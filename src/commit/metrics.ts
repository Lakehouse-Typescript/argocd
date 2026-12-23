/** What a commit server measures. */
import type { GitOperation } from '../git/client.ts';
import type { MetricsRegistry } from '../metrics/registry.ts';

const BUCKETS = [0.1, 0.25, 0.5, 1, 2, 4, 10, 20];

/** Why a hydrated commit was not signed as it should be. */
export type SigningFailure = 'commit' | 'verify' | 'bad_status' | 'wrong_key';

/** Receives the measurements behind the `argocd_commitserver_*` metrics of the original. */
export interface CommitMetrics {
  /** A request starts. The result is called when it ends. */
  commitRequest(repoUrl: string): (isSuccess: boolean) => void;
  /** A request to a Git server starts. The result is called when it ends. */
  gitRequest(operation: GitOperation, repoUrl: string): () => void;
  /** A commit was not pushed because of its signature. */
  signingFailure(repoUrl: string, reason: SigningFailure): void;
}

/** Drops all measurements. */
export const noMetrics: CommitMetrics = {
  commitRequest: () => () => {},
  gitRequest: () => () => {},
  signingFailure() {},
};

/** Adds the metrics of the original to a registry. */
export function commitMetrics(registry: MetricsRegistry): CommitMetrics {
  const name = (suffix: string): string => `argocd_commitserver_${suffix}`;
  const pending = registry.gauge({
    name: name('commit_pending_request_total'),
    help: 'Number of pending commit requests',
    labels: ['repo'],
  });
  const requests = registry.counter({
    name: name('commit_request_total'),
    help: 'Number of commit requests performed handled',
    labels: ['repo', 'response_type'],
  });
  const requestSeconds = registry.histogram(
    {
      name: name('commit_request_duration_seconds'),
      help: 'Commit request duration seconds.',
      labels: ['repo', 'response_type'],
    },
    BUCKETS,
  );
  const gitRequests = registry.counter({
    name: name('git_request_total'),
    help: 'Number of git requests performed by repo server',
    labels: ['repo', 'request_type'],
  });
  const gitSeconds = registry.histogram(
    {
      name: name('git_request_duration_seconds'),
      help: 'Git requests duration seconds.',
      labels: ['repo', 'request_type'],
    },
    BUCKETS,
  );
  const signingFailures = registry.counter({
    name: name('signing_failure_total'),
    help: 'Number of hydrated-commit signing failures, by reason. A non-zero rate means signing is enabled but commits are not being pushed.',
    labels: ['repo', 'reason'],
  });
  return {
    commitRequest(repoUrl) {
      const seconds = stopwatch();
      pending.add([repoUrl], 1);
      return (isSuccess) => {
        const labels = [repoUrl, isSuccess ? 'success' : 'failure'];
        pending.add([repoUrl], -1);
        requests.add(labels);
        requestSeconds.observe(labels, seconds());
      };
    },
    gitRequest(operation, repoUrl) {
      const seconds = stopwatch();
      const labels = [repoUrl, operation];
      gitRequests.add(labels);
      return () => gitSeconds.observe(labels, seconds());
    },
    signingFailure: (repoUrl, reason) => signingFailures.add([repoUrl, reason]),
  };
}

/** Starts to measure time; the result tells the seconds since then. */
function stopwatch(): () => number {
  const start = performance.now();
  return () => (performance.now() - start) / 1000;
}
