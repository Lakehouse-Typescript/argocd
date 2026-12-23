/** Patches of kinds and fields that only the API server knows. */
import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { ResourceOperations } from '../../src/cluster/apply.ts';
import { KubeClient } from '../../src/cluster/client.ts';
import type { JsonObject } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { startApi } from './support/cache.ts';

const reference = (name: string): JsonObject => ({ allOf: [{ $ref: `#/components/schemas/${name}` }] });
const mergedBy = (key: string, items: JsonObject): JsonObject => ({
  type: 'array',
  items,
  'x-kubernetes-patch-merge-key': key,
  'x-kubernetes-patch-strategy': 'merge',
});
const METADATA = { properties: { name: {}, namespace: {}, annotations: { additionalProperties: {} } } };

/** The document of one group and version, with one kind. */
function openApi(gvk: { group: string; version: string; kind: string }, spec: JsonObject, patches: string[]) {
  const schemas = {
    [`new.${gvk.kind}`]: {
      'x-kubernetes-group-version-kind': [gvk],
      properties: { apiVersion: {}, kind: {}, metadata: reference('ObjectMeta'), spec: reference('Spec') },
    },
    ObjectMeta: METADATA,
    Spec: { properties: spec },
    Part: { properties: { name: {}, size: {}, parts: mergedBy('name', reference('Part')) } },
  };
  const content = Object.fromEntries(patches.map((type) => [`application/${type}-patch+json`, {}]));
  const patch = { 'x-kubernetes-group-version-kind': gvk, requestBody: { content } };
  return { components: { schemas }, paths: { '/objects/{name}': { patch }, '/objects': { get: {} } } };
}

async function start(t: TestContext, documents: Record<string, unknown>) {
  const api = await startApi(t);
  const client = new KubeClient(api.connection, { qps: 10_000 });
  t.after(() => client.close());
  let asked = 0;
  api.intercept = ({ path }) => {
    if (!path.startsWith('/openapi/v3/')) return undefined;
    asked++;
    return Object.hasOwn(documents, path)
      ? { status: 200, body: documents[path] }
      : { status: 404, body: { kind: 'Status', reason: 'NotFound', code: 404, message: 'not found' } };
  };
  const operations = new ResourceOperations(client);
  const apply = async (object: KubernetesObject): Promise<string | undefined> => {
    const before = api.requests.length;
    const message = await operations.apply(object, {
      dryRun: 'none',
      force: false,
      validate: false,
      serverSide: false,
      manager: 'argocd-controller',
    });
    assert.match(message, /created|configured|unchanged/);
    const patch = api.requests.slice(before).find(({ method }) => method === 'PATCH');
    if (!patch) return undefined;
    const { metadata: _, ...body } = JSON.parse(patch.body);
    return `${patch.headers['content-type']} ${JSON.stringify(body)}`;
  };
  return { apply, asked: () => asked };
}

const deployment = (spec: JsonObject): KubernetesObject => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'web', namespace: 'default' },
  spec,
});

test('a field of a newer Kubernetes is merged like its server says', async (t) => {
  const gvk = { group: 'apps', version: 'v1', kind: 'Deployment' };
  const spec = { replicas: {}, parts: mergedBy('name', reference('Part')) };
  const { apply, asked } = await start(t, {
    '/openapi/v3/apis/apps/v1': openApi(gvk, spec, ['merge', 'strategic-merge']),
  });
  const parts = (size: number) => [
    { name: 'a', parts: [{ name: 'b', size }] },
    { name: 'c', size: 1 },
  ];
  assert.equal(await apply(deployment({ parts: parts(1) })), undefined);
  assert.equal(
    await apply(deployment({ parts: parts(2) })),
    'application/strategic-merge-patch+json {"spec":{"$setElementOrder/parts":[{"name":"a"},{"name":"c"}],"parts":[{"$setElementOrder/parts":[{"name":"b"}],"name":"a","parts":[{"name":"b","size":2}]}]}}',
  );
  await apply(deployment({ parts: [{ name: 'c' }] }));
  assert.equal(asked(), 1, 'the answer is remembered');
});

test('a field that the server does not know either is an error', async (t) => {
  const gvk = { group: 'apps', version: 'v1', kind: 'Deployment' };
  const { apply } = await start(t, {
    '/openapi/v3/apis/apps/v1': openApi(gvk, { replicas: {} }, ['strategic-merge']),
  });
  await apply(deployment({ replcas: { a: 1 } }));
  await assert.rejects(apply(deployment({ replcas: { a: 2 } })), {
    code: 'INVALID_ARGUMENT',
    message: /unable to find api field in struct DeploymentSpec for the json field "replcas"/,
  });
});

test('without an answer an unknown field is an error', async (t) => {
  const { apply, asked } = await start(t, {});
  await apply(deployment({ parts: [{ name: 'a' }] }));
  await assert.rejects(apply(deployment({ parts: [{ name: 'b' }] })), /unable to find api field/);
  assert.equal(asked(), 1);
  await assert.rejects(apply(deployment({ parts: [{ name: 'b' }] })), /unable to find api field/);
  assert.equal(asked(), 2, 'failures are not remembered');
});
