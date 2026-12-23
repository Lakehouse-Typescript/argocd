/** What the API server answers about ApplicationSets that do not exist yet; from the tests of the original. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  type PreviewOptions,
  previewApplications,
  previewStatus,
  projectOfApplicationSet,
} from '../../src/applicationset/preview.ts';
import { decode } from '../../src/applicationset/schema.ts';
import { ArgoError } from '../../src/errors.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { API, TOKEN, TOKEN_REF } from './providers.ts';
import { appSet, cluster, DEFAULTS, template } from './scenarios.ts';
import { World } from './world.ts';

const world = await World.start({
  objects: [...DEFAULTS, TOKEN, cluster('fake-cluster', 'https://cluster.example.com')],
  routes: [],
  steps: [],
});
after(() => world.close());
const options: PreviewOptions = { services: await world.services() };

const read = (object: KubernetesObject) => decode(object, 'ApplicationSet');

const named = (generator: object, spec: object = {}, metadata: object = {}) =>
  read(appSet({ generators: [generator], template: template('{{name}}'), ...spec }, metadata));

const list = (...names: string[]): object => ({ list: { elements: names.map((name) => ({ name })) } });

test('generates Applications in the namespace of the ApplicationSet', async () => {
  for (const namespace of ['argocd', 'external-namespace']) {
    const applications = await previewApplications(named({ clusters: {} }, {}, { namespace }), options);
    assert.deepEqual(applications.map(({ metadata }) => [metadata.namespace, metadata.name]).sort(), [
      [namespace, 'fake-cluster'],
      [namespace, 'in-cluster'],
    ]);
  }
});

test('reports errors with their log', async () => {
  const broken = named(list('a'), {
    goTemplate: true,
    goTemplateOptions: ['missingkey=error'],
    template: template('{{.nothing}}'),
  });
  await assert.rejects(previewApplications(broken, options), (error) => {
    assert.ok(error instanceof ArgoError);
    const [first, ...lines] = error.message.split('\n');
    const reason =
      'failed to execute go template {{.nothing}}: template: base:1:2: executing "base" at <.nothing>: map has no entry for key "nothing"';
    assert.equal(
      first,
      `unable to generate Applications of ApplicationSet: error generating applications: ${reason}`,
    );
    assert.equal(lines.length, 3);
    assert.match(
      String(lines[0]),
      /^time="[^"]+" level=error msg="error generating application from params" applicationset=guestbook error="/,
    );
    assert.match(
      String(lines[1]),
      /^time="[^"]+" level=info msg="generated 0 applications" applicationset=guestbook$/,
    );
    assert.equal(lines[2], '');
    return true;
  });
  await assert.rejects(previewStatus(broken, options), /^[^\n]*nothing"$/);
});

test('only uses secrets that are meant for SCM providers', async () => {
  const set = named({
    scmProvider: { github: { organization: 'example', api: `${API}/`, tokenRef: TOKEN_REF } },
  });
  await assert.rejects(
    previewApplications(set, options),
    /secret argocd\/token is not a valid SCM creds secret/,
  );
});

test('lists the Applications of a dry run in the status', async () => {
  const set = named(list('a', 'b', 'a'));
  const { status, ...rest } = await previewStatus(
    { ...set, status: { resources: [{ name: 'old' }], conditions: [] } },
    options,
  );
  const { status: _, ...before } = set;
  assert.deepEqual(rest, before);
  assert.deepEqual(status, {
    conditions: [],
    resources: ['a', 'b'].map((name) => ({ namespace: 'argocd', name, health: {} })),
  });
});

test('finds the project', () => {
  assert.equal(projectOfApplicationSet(named(list('a'))), 'default');
  assert.throws(
    () => projectOfApplicationSet(named(list(), { template: template('a', { project: '{{ .project }}' }) })),
    {
      message:
        'the Argo CD API does not currently support creating ApplicationSets with templated `project` fields',
    },
  );
  assert.throws(() => projectOfApplicationSet(named({})), {
    message: 'ApplicationSet guestbook contains unrecognized generators',
  });
});
