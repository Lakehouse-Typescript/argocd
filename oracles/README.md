# Oracles

These Go programs run Argo CD v3.6.7. The `oracle-…` programs answer one JSON call per line,
and the tests record or compare the answers. The `generate-…` programs write assets and source files.
The package and tests use the recorded answers in `test/fixtures`. Build the programs to refresh those fixtures.

```sh
git clone --depth 1 --branch v3.6.7 https://github.com/argoproj/argo-cd
ARGO_CD=$PWD/argo-cd node oracles/build.ts                      # everything into /opt/oracle/bin
ARGO_CD=$PWD/argo-cd node oracles/build.ts oracle-repo argocd   # only these
```

Use the Go version specified in the upstream `go.mod`. Allow about 12 GB of disk space and 15 minutes
for the first build. Go applies the extra files in `overlay/` and the edits in `patches/` only during
compilation, keeping the checkout intact.

| Program | Answers for |
| --- | --- |
| `argocd` | all tests with the real programs; the same file is every program of the original |
| `argocd-ui` | pages of the server; it contains the small user interface of `overlay/ui` |
| `oracle-values` | YAML and JSON, defaults, differences, hidden secrets, health and quantities |
| `oracle-api-server`, `oracle-application-server` | badges, messages about changes, patches, deep links, extensions, webhooks |
| `oracle-applicationset` | generators, the reconciler with a fake cluster, webhooks |
| `oracle-cache` | keys and values in Redis |
| `oracle-cluster` | connections, errors, trees and details of objects, writes to a real cluster |
| `oracle-commands` | the commands and flags of the client |
| `oracle-comparison`, `oracle-controller`, `oracle-sync` | comparison, the loop of the controller, and syncs with a fake cluster (`simcluster`) |
| `oracle-hydrator` | the hydrator and the commit server |
| `oracle-lua` | gopher-lua and `util/lua` |
| `oracle-notifications` | triggers, templates and the requests to services |
| `oracle-policy` | settings, projects, roles, tokens and logins |
| `oracle-repo` | the repo server, Git, sources and tracking |
| `oracle-rpc` | gRPC messages and the REST gateway; with arguments it writes the schema of the API |
| `oracle-smd` | structured merge and diff |
| `policy-record` | what the unit tests of the original call, see [project](../test/fixtures/project/README.md) |

The language oracles run independently of the Argo CD code. They are next to their fixtures: [expr](../test/fixtures/expr),
[gotemplate](../test/fixtures/gotemplate), [jq](../test/fixtures/jq), [jsonnet](../test/fixtures/jsonnet),
[semver](../test/fixtures/semver) and [yaml](../test/fixtures/yaml).

The tests also expect `helm` v4.3.3, `kustomize` v5.8.3 and `hack/git-verify-wrapper.sh` of the original in
`/opt/oracle/bin`, and those on a real cluster use k3s v1.37.4.

## Record again

```sh
RECORD=1 node --test test/rbac/rbac.test.ts   # writes the fixtures of this file
SEED=7 node --test test/rbac/rbac.test.ts     # compares other random cases and writes nothing
```
