# Fixtures

What the original, Argo CD v3.6.7, answers in the tests. Most directories have a README about their files and how to
record them again; [oracles](../../oracles/README.md) are the programs that give the answers.

These directories have no README of their own. `RECORD=1 node --test <file>` writes their `*.json.gz`:

| Directory | Contents | Recorded by |
| --- | --- | --- |
| `application` | Normal forms and warnings of random applications | `test/application/application.test.ts` |
| `controller` | Comparisons, syncs, shards and runs of the control loop with random worlds | the tests of the same names in `test/controller` |
| `diff` | Differences and ignored fields; the YAML and JSON files are copies from `gitops-engine/pkg/diff/testdata` | `test/diff/*.test.ts` |
| `e2e` | The states of 116 applications of `test/e2e/testdata` on a real cluster, and the metrics | `node test/e2e/support/run.ts original`, see `test/e2e/controller.test.ts` |
| `health` | Health of random built-in objects; the YAML files are copies from `gitops-engine/pkg/health/testdata` | `test/health/*.test.ts` |
| `kube` | Quantities, selectors, defaults and three-way merges | `test/kube/*.test.ts` |
| `programs` | Help texts and messages about wrong flags of all programs | `test/programs/usage.test.ts` |
| `sync` | Syncs of random resources with hooks, waves and failures | `test/sync/*.test.ts` |
