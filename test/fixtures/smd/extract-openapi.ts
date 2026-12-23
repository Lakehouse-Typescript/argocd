/**
 * Writes openapi.json.gz: the types of some kinds from the OpenAPI document of a cluster, without descriptions.
 * Usage: kubectl get --raw /openapi/v2 | node test/fixtures/smd/extract-openapi.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const KINDS = [
  ...['ConfigMap', 'CustomResourceDefinition', 'Deployment', 'HelmChart', 'HorizontalPodAutoscaler'],
  ...['MutatingWebhookConfiguration', 'PersistentVolume', 'PersistentVolumeClaim', 'PodDisruptionBudget'],
  ...['Service', 'ValidatingWebhookConfiguration'],
];

type Definition = { 'x-kubernetes-group-version-kind'?: { kind: string }[] };
const { definitions } = JSON.parse(readFileSync(0, 'utf8')) as { definitions: Record<string, Definition> };
const extract: Record<string, Definition> = {};

function add(name: string): void {
  const definition = definitions[name];
  if (definition === undefined || name in extract) return;
  extract[name] = definition;
  for (const [, target = ''] of JSON.stringify(definition).matchAll(/"\$ref":"#\/definitions\/([^"]+)"/g)) add(target);
}

for (const [name, definition] of Object.entries(definitions))
  if (definition['x-kubernetes-group-version-kind']?.some(({ kind }) => KINDS.includes(kind))) add(name);

const document = {
  swagger: '2.0',
  info: { title: 'Kubernetes', version: 'extract' },
  paths: {},
  definitions: Object.fromEntries(Object.entries(extract).sort(([a], [b]) => (a < b ? -1 : 1))),
};
// Fields named `description` have an object as their value, not a text.
const json = JSON.stringify(document, (key, value) =>
  key === 'description' && typeof value === 'string' ? undefined : value,
);
writeFileSync(join(import.meta.dirname, 'openapi.json.gz'), gzipSync(json, { level: 9 }));
