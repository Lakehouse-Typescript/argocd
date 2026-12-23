/** Flags of the commands that make or change applications. */
import type { Pool } from './generate.ts';

/** Files that the values of the flags name, and manifests. */
export const FILES = {
  'values.yaml': 'replicas: 3\nimage:\n  tag: v9\n',
  'broken.yaml': 'a: [1\n',
  'app.yaml': `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: from-file
spec:
  project: default
  destination:
    server: https://kubernetes.default.svc
    namespace: demo
  source:
    repoURL: https://git.example.com/apps.git
    path: demo
`,
  'two.yaml': `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: one
spec:
  project: default
  destination: {name: in-cluster, namespace: demo}
  sources:
  - {repoURL: 'https://git.example.com/apps.git', path: one}
  - {repoURL: 'https://git.example.com/apps.git', path: two}
---
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: two
  namespace: team-a
  annotations: {a: b}
spec:
  destination: {}
  source: {repoURL: 'https://git.example.com/apps.git', path: one}
`,
  'list.yaml': '- a\n',
  // Changes the file once, and shows what the user gets to see.
  'edit.sh': 'cat "$2"\n[ -e done ] && exit\ntouch done\ncp "$1" "$2"\n',
  'other.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\n',
  'app.json':
    '{"kind":"Application","metadata":{"name":"json"},"spec":{"destination":{},"source":{"repoURL":"https://git.example.com/a.git"}}}',
};

/** What an application looks like: the flags of `app create` and `app set`. */
export const SPEC: Pool = {
  repo: ['https://git.example.com/other.git', 'oci://registry.example.com/apps', ''],
  path: ['apps/web', '.'],
  revision: ['v1', 'main'],
  'revision-history-limit': ['0', '3', '-1'],
  'dest-server': ['https://other.example.com'],
  'dest-name': ['production'],
  'dest-namespace': ['web', ''],
  project: ['platform'],
  'sync-policy': ['none', 'auto', 'automated', 'automatic', 'never'],
  'auto-prune': [true, 'false'],
  'self-heal': [true, 'false'],
  'allow-empty': [true],
  'sync-option': ['Prune=false', '!Prune=false', 'CreateNamespace=true', '!ServerSideApply=true', 'x'],
  'sync-retry-limit': ['0', '5', '-1'],
  'sync-retry-backoff-duration': ['10s', '1h30m'],
  'sync-retry-backoff-max-duration': ['5m'],
  'sync-retry-backoff-factor': ['1', '3'],
  'sync-retry-refresh': [true],
  'sync-source-branch': ['env/test'],
  'sync-source-path': ['app'],
  'hydrate-to-branch': ['env/test-next'],
  'dry-source-repo': ['https://git.example.com/dry.git'],
  'dry-source-path': ['app'],
  'dry-source-revision': ['HEAD'],
  parameter: ['image.tag=v2', 'image.tag=', 'a.b=c=d', 'broken'],
  values: ['values.yaml', 'a.yaml'],
  'values-literal-file': ['values.yaml', 'broken.yaml', 'missing.yaml'],
  'ignore-missing-value-files': [true, 'false'],
  'release-name': ['web'],
  'helm-set': ['a=1', 'a=1,b=2', 'x', 'b={1\\,2}'],
  'helm-set-string': ['a=1', 'c=true'],
  'helm-set-file': ['f=files/a.txt', 'g'],
  'helm-version': ['v3', 'v2'],
  'helm-pass-credentials': [true, 'false'],
  'helm-skip-crds': [true],
  'helm-skip-tests': [true],
  'helm-skip-schema-validation': [true],
  'helm-namespace': ['web'],
  'helm-kube-version': ['1.30'],
  'helm-api-versions': ['v1', 'apps/v1'],
  'helm-chart': ['shop'],
  nameprefix: ['test-', ''],
  namesuffix: ['-v2'],
  'kustomize-image': ['example.com/shop:v2', 'example.com/shop@sha256:00', 'a=b:c', 'example.com/new'],
  'kustomize-common-label': ['a=b', 'c=d', 'x'],
  'kustomize-common-annotation': ['a=b', 'example.com/x=y'],
  'kustomize-force-common-label': [true],
  'kustomize-force-common-annotation': [true],
  'kustomize-label-without-selector': [true],
  'kustomize-label-include-templates': [true],
  'kustomize-namespace': ['web'],
  'kustomize-version': ['v4.0.0'],
  'kustomize-replica': ['web=2', 'web=x', 'api=1', 'broken'],
  'kustomize-kube-version': ['1.30'],
  'kustomize-api-versions': ['v1'],
  'ignore-missing-components': [true],
  'directory-recurse': [true, 'false'],
  'directory-include': ['*.yaml'],
  'directory-exclude': ['test/*'],
  'jsonnet-tla-str': ['a=1', 'b'],
  'jsonnet-tla-code': ['c=true'],
  'jsonnet-ext-var-str': ['a=1'],
  'jsonnet-ext-var-code': ['d=[1]'],
  'jsonnet-libs': ['lib', 'vendor'],
  'config-management-plugin': ['other', ''],
  'plugin-env': ['A=3', 'C=4', 'x'],
  env: ['prod'],
  ref: ['values'],
  'source-name': ['chart', 'values', 'none'],
  validate: [true, 'false'],
};

/** Flags that `app create` has beside those. */
export const CREATE: Pool = {
  ...SPEC,
  name: ['web', 'shop'],
  label: ['a=b', 'broken'],
  annotations: ['a=b', 'example.com/x=y', 'z'],
  'app-namespace': ['team-a'],
  'set-finalizer': [true],
  upsert: [true],
};
