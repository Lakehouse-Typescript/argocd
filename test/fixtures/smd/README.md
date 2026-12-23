# Structured merge and diff fixtures

Input and expected results for `test/smd`, `test/diff/server-side.test.ts` and `test/diff/managed-fields.test.ts`.

| File                                 | Contents                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `tables.json.gz`                     | the test tables in the Go tests of structured-merge-diff v6.4.2 (`typed/*_test.go`)        |
| `openapi.json.gz`                    | the types of some kinds from the `/openapi/v2` document of a k3s cluster                   |
| `desired-*.yaml`, `live-*.yaml`      | copies from `util/argo/testdata` of Argo CD v3.6.7                                         |
| other `*.json.gz`                    | recorded answers of the original, see `test/support/conformance.ts`                        |
| `oracle.go.txt`                      | the program that gives those answers                                                       |

## Regenerating

The oracle needs a Go module with the same requirements as `gitops-engine` and `util/argo` of Argo CD. The empty
assembly file lets it use `go:linkname`:

```sh
mkdir smd && cp /path/to/argocd-typescript/test/fixtures/smd/oracle.go.txt smd/main.go && touch smd/linkname.s
go build -o /opt/oracle/bin/oracle-smd ./smd
```

Record all answers again, or compare with the running oracle on other random input:

```sh
RECORD=1 node --test 'test/smd/*.test.ts' test/diff/server-side.test.ts test/diff/managed-fields.test.ts
SEED=7 node --test 'test/smd/*.test.ts' test/diff/server-side.test.ts test/diff/managed-fields.test.ts
```

The other files:

```sh
sh test/fixtures/smd/dump-tables.sh <directory of that Go module>
kubectl get --raw /openapi/v2 | node test/fixtures/smd/extract-openapi.ts
```

`assets/kubernetes-smd-schema.json.gz` comes from `scripts/smd-schema-generator.go.txt`.
