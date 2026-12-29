import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareSyncManifests } from '../../src/client-api.ts';
import { parseManifests } from '../../src/controller/manifests.ts';
import { parseJson } from '../../src/json/index.ts';

const options = { appName: 'receipts', namespace: 'sales' };
const tracking = 'argocd.argoproj.io/tracking-id';

test('local sync preserves rendered names, scalars, selectors and list order', () => {
  const yaml = [
    '---',
    '# Source: receipts/templates/config.yaml',
    'apiVersion: v1',
    'kind: ConfigMap',
    'metadata: {name: prices}',
    'data:',
    '  receipt: "9007199254740993"',
    '  note: |',
    '    ---',
    '    details',
    '--- # resources',
    'apiVersion: v1',
    'kind: List',
    'items:',
    '  - apiVersion: v1',
    '    kind: Service',
    '    metadata: {name: receipts, namespace: web}',
    '    spec: {selector: {app: receipts}}',
    '  - apiVersion: demo/v1',
    '    kind: Receipt',
    '    metadata: {name: latest}',
    '    spec: {id: 9007199254740993}',
    '---',
    '# Empty document',
  ].join('\r\n');
  const bodies = prepareSyncManifests(yaml, options);
  assert.deepEqual(prepareSyncManifests(bodies, options), bodies);
  const objects = parseManifests(bodies);
  assert.deepEqual(
    objects.map((item) => item.kind),
    ['ConfigMap', 'Service', 'Receipt'],
  );
  assert.deepEqual(objects[0]?.data, { receipt: '9007199254740993', note: '---\ndetails\n' });
  assert.deepEqual(objects[1]?.spec, { selector: { app: 'receipts' } });
  assert.deepEqual(objects[2]?.spec, { id: 9007199254740993n });
  assert.deepEqual(
    objects.map((item) => item.metadata?.annotations?.[tracking]),
    [
      'receipts:/ConfigMap:sales/prices',
      'receipts:/Service:web/receipts',
      'receipts:demo/Receipt:sales/latest',
    ],
  );
});

test('applies installation settings and leaves CRDs untracked', () => {
  const bodies = prepareSyncManifests(
    [
      'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: costs}',
      'apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: receipts.demo}',
    ],
    { ...options, trackingMethod: 'annotation+label', appLabelKey: 'team/owner', installationID: 'west' },
  );
  const [config, crd] = parseManifests(bodies);
  assert.deepEqual(config?.metadata?.labels, { 'team/owner': 'receipts' });
  assert.equal(config?.metadata?.annotations?.['argocd.argoproj.io/installation-id'], 'west');
  assert.deepEqual(crd?.metadata, { name: 'receipts.demo' });
  assert.throws(() => prepareSyncManifests([...bodies, 'metadata: {name: missing-kind}'], options), {
    code: 'YAML_INVALID',
  });
});

test('exact JSON parsing covers the first, repeated, spaced and negative integer positions', () => {
  const id = 9007199254740993n;
  assert.equal(parseJson(String(id)), id);
  assert.deepEqual(parseJson('[-9007199254740993,\r\n 9007199254740993,9007199254740993]'), [-id, id, id]);
  assert.deepEqual(parseJson('{"id":-9007199254740993,"copy":"9007199254740993"}'), {
    id: -id,
    copy: String(id),
  });
});
