# Application side of the API server

What the original answers and changes in the scenes of `test/server/application`, `test/server/applicationset` and
`test/server/extension`. For a scene, the original `argocd-server` and `argocd-repo-server` run with a Redis and a
Kubernetes API in memory (`test/cluster/support/fake-api-server.ts`); a recording has its answers and the objects that
are left at the end. Random parts such as times and versions are replaced by names like `<time>`.

To record a scene again, which needs `/opt/oracle/bin/argocd` and a `redis-server`:

```sh
RECORD=1 node --test test/server/application/changes.test.ts
```

`extension-configs`, `patches` and `random-patches` have the answers of the Go code of the original, asked through
`/opt/oracle/core/appserver` (built as `/opt/oracle/bin/oracle-appserver`). `SEED=7` makes other random patches and asks
the oracle without a recording.

`test/server/application/cluster.test.ts` has no recording. It compares both servers on a real cluster, with
`KUBECONFIG_TEST` set.
