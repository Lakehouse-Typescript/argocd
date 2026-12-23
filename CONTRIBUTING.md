# Contributing

## Commands

```sh
npm ci
npm run lint        # Biome: lint and formatting
npm run typecheck
npm test            # unit and conformance tests, no cluster needed
npm run build
npm run check:package
```

Node runs the TypeScript sources directly (type stripping), so no build is needed to run a test:
`node --test test/lua/interpreter.test.ts`.

## Code conventions

- Strict TypeScript with `erasableSyntaxOnly`: no enums, namespaces or parameter properties. No `any`.
- Relative imports carry the `.ts` extension; Node built-ins use the `node:` prefix; type-only imports use `import type`.
- Files are `kebab-case.ts`. Exported names have a doc comment that says what a caller needs to know.
- Every thrown error is an `ArgoError` (or a subclass) from `src/errors.ts` with a stable `code`.
- Kubernetes objects are plain JSON values. Never mutate an argument unless the function name says so.
- Dynamic keys that come from users go into `Map` or a null-prototype object, never a plain `{}` lookup that can
  hit `Object.prototype`.
- Anything that evaluates user input (Lua, templates, jq, regular expressions, globs) has a step or size budget.
  User-supplied regular expressions run on RE2 (`re2js`), never on `RegExp`.

## Tests

Behaviour is checked against the original Argo CD v3.6.7, not against our own output. The answers under `test/fixtures`
were produced by the original or by the Go library it uses; the README there says how to record them again, and
[`oracles/`](oracles/README.md) has the programs for it.

`npm test` needs Git, and uses GnuPG, Helm, Kustomize and curl. What needs more is skipped when it is not there:

| For | Set | Takes |
| --- | --- | --- |
| tests on a real cluster, which create and delete namespaces of their own | `KUBECONFIG_TEST=<kubeconfig>` | 5 minutes |
| `test/e2e`, which compares 116 deployments and needs the cluster for itself | also `TESTDATA=<argo-cd>/test/e2e/testdata` | 11 minutes |
| other random cases than the recorded ones | `SEED=<number>`, and the oracles | |

`KUBECONFIG_TEST=<kubeconfig> node test/e2e/benchmark.ts ours 500` measures how long many applications take; with
`original` it measures `/opt/oracle/bin/argocd` in the same way.

`npm run check:package` installs the built package into an empty project and compiles the examples of the README and of
`docs/sdk.md`.
