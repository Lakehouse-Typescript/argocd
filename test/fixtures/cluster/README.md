# Fixtures of the cluster tests

What the original (Argo CD v3.6.7 with its versions of gitops-engine and kubectl) answers to the calls in the tests.
The `*.json.gz` files are written by the tests themselves when `RECORD=1` is set. They need the oracle
`/opt/oracle/bin/oracle-cluster`, a small Go program that links the code of the original; its source and build script
are in `/opt/oracle/core/cluster`.

| File | Contents | Recorded by |
| --- | --- | --- |
| `apply.json.gz` | Messages and stored objects of writes to a real cluster | `RECORD=1 KUBECONFIG_TEST=<kubeconfig> node --test test/cluster/apply-k3s.test.ts` |
| `cluster-config.json.gz` | Connections for cluster secrets | `RECORD=1 node --test test/cluster/connection.test.ts` |
| `hierarchy.json.gz` | Trees of random objects | `RECORD=1 node --test test/cluster/hierarchy.test.ts` |
| `info.json.gz` | Details of objects, such as images and networking | `RECORD=1 node --test test/cluster/info.test.ts` |
| `kubeconfig.json.gz` | Connections for kubeconfig files, and their errors | `RECORD=1 node --test test/cluster/connection.test.ts` |
| `response.json.gz` | Errors for failure answers of an API server | `RECORD=1 node --test test/cluster/connection.test.ts` |

These files are copies from the tests of the original:

- `info-objects.yaml`: the objects of `controller/cache/info_test.go`.
- `kubectl-output.json`: input and result of `TestCleanKubectlOutput` in `gitops-engine/pkg/utils/kube/kube_test.go`.

Tests that need a real cluster are skipped unless `KUBECONFIG_TEST` names a kubeconfig. They create and delete
namespaces that start with `cluster-`.
