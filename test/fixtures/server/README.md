# Fixtures for `src/server` and `src/badge`

The `*.json.gz` files hold what the original (Argo CD v3.6.7) does. The tests write them when `RECORD=1` is set.

Most of them are scenes, see `test/server/scene.ts`: the answers of `argocd-server` to a list of requests, and the
objects that are in the cluster afterwards. Each file has the name of its scene. Recording needs

- `/opt/oracle/bin/argocd`, the program of the original, which runs as API server and as repo server,
- `/usr/bin/redis-server`,
- `KUBECONFIG_TEST` with the path of a kubeconfig for a cluster that has the CRDs of Argo CD. The scenes run in new
  namespaces `srv-<scene>`, which are deleted afterwards.

| File | Contents | Recorded by |
| --- | --- | --- |
| `accounts`, `account-changes`, `anonymous`, `can-i`, `can-i-rollback`, `disable-auth`, `provider`, `settings`, `settings-dex`, `tokens` | Accounts, sessions, permissions, settings | `RECORD=1 node --test test/server/account.test.ts` |
| `clusters`, `cluster-changes` | Clusters | `RECORD=1 node --test test/server/cluster.test.ts` |
| `repositories`, `repository-changes`, `repocreds`, `sources`, `hydrator-disabled` | Repositories and credentials | `RECORD=1 node --test test/server/repository.test.ts` |
| `projects`, `project-changes`, `project-tokens`, `projects-in-use` | Projects, their roles and tokens | `RECORD=1 node --test test/server/project.test.ts` |
| `certificates`, `gpg-keys`, `notifications` | Keys, certificates, notifications | `RECORD=1 node --test test/server/keys.test.ts` |
| `client-accounts`, `client-projects`, `client-others` | Output and exit codes of the original's command line client | `RECORD=1 node --test test/server/client.test.ts` |
| `files`, `base-href`, `root-path`, `routes` | Pages, files, redirects and unknown paths | `RECORD=1 node --test test/server/http.test.ts` |
| `swagger` | Headers of the description of the REST API | `RECORD=1 node --test test/server/swagger.test.ts` |
| `metrics` | The page with metrics | `RECORD=1 node --test --test-name-pattern "metrics on" test/server/api-server.test.ts` |
| `badge` | Badges for many queries | `RECORD=1 node --test test/server/badge.test.ts` |
| `spec-difference` | Messages about different objects | `RECORD=1 node --test test/server/spec-difference.test.ts` |

`badge` and `spec-difference` come from the oracle `/opt/oracle/bin/oracle-apiserver`, a small Go program that links the
code of the original. Its source is `/opt/oracle/core/apiserver`; build it with
`cd /opt/oracle/core && go build -mod=mod -o /opt/oracle/bin/oracle-apiserver ./apiserver`.

`ui` is a small user interface. The scenes in `http.test.ts` need a program of the original that contains it. Build it in
the repository of the original with
`GOFLAGS=-mod=mod go build -overlay /opt/oracle/core/apiserver/ui/overlay.json -o /opt/oracle/bin/argocd-ui ./cmd`.

`certificate.pem` is a certificate for `example.com` that was made with `openssl req -x509` for these tests.

`LIVE=1` plays the scenes with our server on the real cluster instead of the fake one.
