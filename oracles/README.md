# Oracles

Go programs that run the code of the original, Argo CD v3.6.7. The `oracle-…` programs answer calls in JSON, one per
line, and the tests record or compare the answers. The `generate-…` programs write assets and source files. Nobody needs
them to use this package, or to run its tests: the answers are in `test/fixtures`.

```sh
git clone --depth 1 --branch v3.6.7 https://github.com/argoproj/argo-cd
ARGO_CD=$PWD/argo-cd node oracles/build.ts                      # everything into /opt/oracle/bin
ARGO_CD=$PWD/argo-cd node oracles/build.ts oracle-repo argocd   # only these
```

This needs the version of Go that `go.mod` of the original names, about 12 GB of disk space, and the first time about 15
minutes. The checkout does not change: `overlay/` adds files to its packages, and `patches/` changes a few lines, only
while Go compiles.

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

The languages have oracles without the code of Argo CD. They are next to their fixtures: [expr](../test/fixtures/expr),
[gotemplate](../test/fixtures/gotemplate), [jq](../test/fixtures/jq), [jsonnet](../test/fixtures/jsonnet),
[semver](../test/fixtures/semver) and [yaml](../test/fixtures/yaml).

The tests also expect `helm` v4.3.3, `kustomize` v5.8.3 and `hack/git-verify-wrapper.sh` of the original in
`/opt/oracle/bin`, and those on a real cluster use k3s v1.37.4.

## Record again

```sh
RECORD=1 node --test test/rbac/rbac.test.ts   # writes the fixtures of this file
SEED=7 node --test test/rbac/rbac.test.ts     # compares other random cases and writes nothing
```
