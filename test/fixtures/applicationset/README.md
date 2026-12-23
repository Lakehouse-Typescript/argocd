# Fixtures of the ApplicationSet tests

The `*.json.gz` files hold the answers of the original (Argo CD v3.6.7) to the calls in the tests. The tests write them
when `RECORD=1` is set, and compare new random cases with the original when `SEED=<number>` is set:

```sh
RECORD=1 node --test test/applicationset/rollout.test.ts   # always a whole file: its tests share their random numbers
SEED=7 node --test test/applicationset/fuzz.test.ts
```

| File | Contents | Recorded by |
| --- | --- | --- |
| `rendered-*`, `slugs-of-branches`, `invalid-generators`, `decoded-ApplicationSets` | Rendered templates, name functions, messages of the validation, ApplicationSets as Go decodes them | `render.test.ts` |
| `generators`, `plugin`, `fuzz` | Applications and conditions for given and random generators and templates | the test of that name |
| `reconciler` | Objects and events after several reconciles | `reconciler.test.ts` |
| `rollout`, `random-rollouts` | The same for `RollingSync` and deletions in order, while the health of Applications changes | `rollout.test.ts` |
| `application-changes`, `application-set-changes` | Which changes start a reconcile | `triggers.test.ts` |
| `scm-*`, `pulls-*` | Requests to a mock of the provider, and the parameters from its answers | `scm-provider.test.ts`, `scm-cloud.test.ts`, `pull-request.test.ts` |
| `webhook-*` | Answers to webhooks, and the ApplicationSets that they refresh | `webhook.test.ts` |

## The oracle

Recording needs `oracle-applicationset`, a Go program that runs the generators, the reconciler with a fake cluster, and
the webhook handler of the original; see [oracles](../../../oracles/README.md).

## Generated sources

`src/applicationset/schema-data.ts` is the output of `generate-applicationset-schema`, and
`src/applicationset/transliteration-data.ts` that of
`generate-transliteration | node scripts/applicationset-transliteration.ts`. Both programs are in `oracles/`.

## In a real cluster

`live.test.ts` runs the original controller and ours side by side, in the namespaces `appset-original` and
`appset-ours`, which it creates and deletes. It is skipped unless `KUBECONFIG_TEST` names a kubeconfig, and needs the
CRDs of Argo CD in the cluster, `/opt/oracle/bin/argocd` and `redis-server`. `KEEP_LOGS=<directory>` keeps the logs.
It takes about a minute.
