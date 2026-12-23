/**
 * Makes `assets/installation.json.gz`, the objects that an installation of Argo CD needs in its cluster, from the
 * manifests of Argo CD: `node scripts/installation-objects.ts /path/to/argo-cd`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { stringifyJson } from '../src/json/index.ts';
import { parseYaml } from '../src/yaml/index.ts';

const [root] = process.argv.slice(2);
if (root === undefined) throw new Error('usage: node scripts/installation-objects.ts /path/to/argo-cd');

const read = (path: string): unknown => parseYaml(readFileSync(join(root, 'manifests', path), 'utf8'));
const definitions = ['application', 'applicationset', 'appproject'].map((name) =>
  read(`crds/${name}-crd.yaml`),
);
const settings = ['cm', 'rbac-cm', 'ssh-known-hosts-cm', 'tls-certs-cm', 'gpg-keys-cm', 'secret'].map(
  (name) => read(`base/config/argocd-${name}.yaml`),
);
const file = join(import.meta.dirname, '../assets/installation.json.gz');
writeFileSync(file, gzipSync(stringifyJson({ definitions, settings }), { level: 9 }));
