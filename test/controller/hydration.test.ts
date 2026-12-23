/** The controller with a repo server and a commit server, and a real repository. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommitServer } from '../../src/commit/index.ts';
import { getObject } from '../../src/json/index.ts';
import { stringifyYaml } from '../../src/yaml/index.ts';
import { until } from '../cluster/support/cache.ts';
import { TestRepository } from '../git/support.ts';
import { startRepoServer } from '../repo/service-support.ts';
import { configMap, Installation, NAMESPACE } from './support/installation.ts';

test('manifests are rendered to a branch and deployed from there', async (t) => {
  const repository = new TestRepository();
  const settings = (color: string) => ({
    'base/settings.yaml': stringifyYaml(configMap('settings', { color })),
  });
  const first = repository.commit(settings('blue'));

  const installation = await Installation.start(t);
  const { api } = installation;
  installation.putApplication('guestbook', {
    spec: {
      sourceHydrator: {
        drySource: { repoURL: repository.url, targetRevision: 'master', path: 'base' },
        syncSource: { targetBranch: 'env/test', path: 'guestbook' },
      },
      syncPolicy: { automated: {} },
    },
  });
  const commitServer = await CommitServer.start();
  t.after(() => commitServer.close());
  await installation.startController({
    repoService: await startRepoServer(),
    commitService: commitServer,
    tuning: { resyncMs: 2000, resyncJitterMs: 0 },
  });
  const color = () => getObject(api.get('v1', 'ConfigMap', 'web', 'settings'), 'data')?.color;
  const hydration = () => installation.application('guestbook')?.status?.sourceHydrator?.currentOperation;

  await until(() => color() === 'blue');
  assert.equal(hydration()?.phase, 'Hydrated');
  assert.equal(hydration()?.drySHA, first);
  const hydrated = repository.git('rev-parse', 'env/test');
  assert.equal(hydration()?.hydratedSHA, hydrated);
  await until(() => installation.application('guestbook')?.status?.sync?.revision === hydrated);
  assert.match(repository.git('show', 'env/test:guestbook/manifest.yaml'), /color: blue/);

  const second = repository.commit(settings('green'));
  // The repo server remembers for some minutes which commit a branch has, unless somebody asks for hydration.
  const application = api.get('argoproj.io/v1alpha1', 'Application', NAMESPACE, 'guestbook');
  const annotations = { 'argocd.argoproj.io/hydrate': 'normal' };
  api.put({ ...application, metadata: { ...application?.metadata, annotations } });
  await until(() => color() === 'green', 'a new commit is found');
  assert.equal(hydration()?.drySHA, second);
});
