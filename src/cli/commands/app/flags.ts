/** The flags that describe an application, for the commands that create or change one. */
import { bool, duration, type FlagValues, int, int64, text, texts } from '../../parser/flags.ts';

/** Their definitions. */
export const appFlags = {
  'allow-empty': bool({ usage: 'Set allow zero live resources for automated sync policy' }),
  'auto-prune': bool({ usage: 'Set automatic pruning for automated sync policy' }),
  'config-management-plugin': text({ usage: 'Config management plugin name' }),
  'dest-name': text({ usage: 'K8s cluster Name (e.g. minikube)' }),
  'dest-namespace': text({ usage: 'K8s target namespace' }),
  'dest-server': text({ usage: 'K8s cluster URL (e.g. https://kubernetes.default.svc)' }),
  'directory-disable-extension-filter': bool({
    usage:
      'Disable the built-in file-extension filter so that include/exclude patterns can match files with custom extensions (e.g. *.yaml.sealed). By default (false), only files with a .yaml, .yml, .json, or .jsonnet extension are considered manifests',
  }),
  'directory-exclude': text({
    usage: 'Set glob expression used to exclude files from application source path',
  }),
  'directory-include': text({
    usage: 'Set glob expression used to include files from application source path',
  }),
  'directory-recurse': bool({ usage: 'Recurse directory' }),
  'dry-source-path': text({ usage: 'Path in repository to the app directory for the dry source' }),
  'dry-source-repo': text({ usage: 'Repository URL of the app dry source' }),
  'dry-source-revision': text({ usage: 'Revision of the app dry source' }),
  env: text({ usage: 'Application environment to monitor' }),
  'helm-api-versions': texts({
    usage:
      'Helm api-versions (in format [group/]version/kind) to use when running helm template (Can be repeated to set several values: --helm-api-versions traefik.io/v1alpha1/TLSOption --helm-api-versions v1/Service). If not set, use the api-versions from the destination cluster',
  }),
  'helm-chart': text({ usage: 'Helm Chart name' }),
  'helm-kube-version': text({
    usage:
      'Helm kube-version to use when running helm template. If not set, use the kube version from the destination cluster',
  }),
  'helm-namespace': text({
    usage: 'Helm namespace to use when running helm template. If not set, use app.spec.destination.namespace',
  }),
  'helm-pass-credentials': bool({ usage: 'Pass credentials to all domain' }),
  'helm-set': texts({
    usage:
      'Helm set values on the command line (can be repeated to set several values: --helm-set key1=val1 --helm-set key2=val2)',
  }),
  'helm-set-file': texts({
    usage:
      'Helm set values from respective files specified via the command line (can be repeated to set several values: --helm-set-file key1=path1 --helm-set-file key2=path2)',
  }),
  'helm-set-string': texts({
    usage:
      'Helm set STRING values on the command line (can be repeated to set several values: --helm-set-string key1=val1 --helm-set-string key2=val2)',
  }),
  'helm-skip-crds': bool({ usage: 'Skip helm crd installation step' }),
  'helm-skip-schema-validation': bool({ usage: 'Skip helm schema validation step' }),
  'helm-skip-tests': bool({ usage: 'Skip helm test manifests installation step' }),
  'helm-version': text({ usage: 'Helm version' }),
  'hydrate-to-branch': text({ usage: 'The branch to hydrate the app to' }),
  'ignore-missing-components': bool({
    usage: 'Ignore locally missing component directories when setting Kustomize components',
  }),
  'ignore-missing-value-files': bool({
    usage: 'Ignore locally missing valueFiles when setting helm template --values',
  }),
  'jsonnet-ext-var-code': texts({ usage: 'Jsonnet ext var' }),
  'jsonnet-ext-var-str': texts({ usage: 'Jsonnet string ext var' }),
  'jsonnet-libs': texts({ usage: 'Additional jsonnet libs (prefixed by repoRoot)' }),
  'jsonnet-tla-code': texts({ usage: 'Jsonnet top level code arguments' }),
  'jsonnet-tla-str': texts({ usage: 'Jsonnet top level string arguments' }),
  'kustomize-api-versions': texts({
    usage:
      'api-versions (in format [group/]version/kind) to use when running helm template (Can be repeated to set several values: --helm-api-versions traefik.io/v1alpha1/TLSOption --helm-api-versions v1/Service). If not set, use the api-versions from the destination cluster. Only applicable when Helm is enabled for Kustomize builds',
  }),
  'kustomize-common-annotation': texts({ usage: 'Set common labels in Kustomize' }),
  'kustomize-common-label': texts({ usage: 'Set common labels in Kustomize' }),
  'kustomize-force-common-annotation': bool({ usage: 'Force common annotations in Kustomize' }),
  'kustomize-force-common-label': bool({ usage: 'Force common labels in Kustomize' }),
  'kustomize-image': texts({
    usage:
      'Kustomize images (e.g. --kustomize-image node:8.15.0 --kustomize-image mysql=mariadb,alpine@sha256:24a0c4b4a4c0eb97a1aabb8e29f18e917d05abfe1b7a7c07857230879ce7d3d)',
  }),
  'kustomize-kube-version': text({
    usage:
      'kube-version to use when running helm template. If not set, use the kube version from the destination cluster. Only applicable when Helm is enabled for Kustomize builds',
  }),
  'kustomize-label-include-templates': bool({ usage: 'Apply common label to resource templates' }),
  'kustomize-label-without-selector': bool({
    usage:
      'Do not apply common label to selectors. Also do not apply label to templates unless --kustomize-label-include-templates is set',
  }),
  'kustomize-namespace': text({ usage: 'Kustomize namespace' }),
  'kustomize-replica': texts({
    usage:
      'Kustomize replicas (e.g. --kustomize-replica my-development=2 --kustomize-replica my-statefulset=4)',
  }),
  'kustomize-version': text({ usage: 'Kustomize version' }),
  nameprefix: text({ usage: 'Kustomize nameprefix' }),
  namesuffix: text({ usage: 'Kustomize namesuffix' }),
  parameter: texts({
    short: 'p',
    usage: 'set a parameter override (e.g. -p guestbook=image=example/guestbook:latest)',
  }),
  path: text({ usage: 'Path in repository to the app directory, ignored if a file is set' }),
  'plugin-env': texts({ usage: 'Additional plugin envs' }),
  project: text({ usage: 'Application project name' }),
  ref: text({ usage: 'Ref is reference to another source within sources field' }),
  'release-name': text({ usage: 'Helm release-name' }),
  repo: text({ usage: 'Repository URL, ignored if a file is set' }),
  revision: text({
    usage: 'The tracking source branch, tag, commit or Helm chart version the application will sync to',
  }),
  'revision-history-limit': int({ usage: 'How many items to keep in revision history', default: 10 }),
  'self-heal': bool({ usage: 'Set self healing for automated sync policy' }),
  'source-name': text({ usage: 'Name of the source from the list of sources of the app.' }),
  'sync-option': texts({
    usage: 'Add or remove a sync option, e.g add `Prune=false`. Remove using `!` prefix, e.g. `!Prune=false`',
  }),
  'sync-policy': text({
    usage:
      'Set the sync policy (one of: manual (aliases of manual: none), automated (aliases of automated: auto, automatic))',
  }),
  'sync-retry-backoff-duration': duration({
    usage: 'Sync retry backoff base duration. Input needs to be a duration (e.g. 2m, 1h)',
    default: 5_000_000_000n,
  }),
  'sync-retry-backoff-factor': int64({
    usage: 'Factor multiplies the base duration after each failed sync retry',
    default: 2,
  }),
  'sync-retry-backoff-max-duration': duration({
    usage: 'Max sync retry backoff duration. Input needs to be a duration (e.g. 2m, 1h)',
    default: 180_000_000_000n,
  }),
  'sync-retry-limit': int64({ usage: 'Max number of allowed sync retries' }),
  'sync-retry-refresh': bool({
    usage: 'Indicates if the latest revision should be used on retry instead of the initial one',
  }),
  'sync-source-branch': text({ usage: 'The branch from which the app will sync' }),
  'sync-source-path': text({ usage: 'The path in the repository from which the app will sync' }),
  'tag-prefix': text({
    usage: 'Filter git tags by this prefix before evaluating targetRevision as a semver constraint',
  }),
  validate: bool({ usage: 'Validation of repo and cluster', default: true }),
  values: texts({ usage: 'Helm values file(s) to use' }),
  'values-literal-file': text({ usage: 'Filename or URL to import as a literal Helm values block' }),
};

/** Their values. */
export type AppOptions = FlagValues<typeof appFlags>;
