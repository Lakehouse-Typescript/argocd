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

Node strips types as it runs the source. Run a test directly with
`node --test test/lua/interpreter.test.ts`.

## Code conventions

- Use strict TypeScript with `erasableSyntaxOnly`. Replace enums with literal unions, namespaces with ES modules and parameter properties with explicit class fields. Replace `any` with a concrete type or `unknown` and narrow it.
- Relative imports carry the `.ts` extension; Node built-ins use the `node:` prefix; type-only imports use `import type`.
- Files are `kebab-case.ts`. Exported names have a doc comment that says what a caller needs to know.
- Every thrown error is an `ArgoError` (or a subclass) from `src/errors.ts` with a stable `code`.
- Treat Kubernetes objects as plain JSON. Keep arguments intact unless the function name explicitly describes mutation.
- Store user-supplied keys in a `Map` or a null-prototype object to keep lookups separate from `Object.prototype`.
- Anything that evaluates user input (Lua, templates, jq, regular expressions, globs) has a step or size budget.
  Run every user-supplied regular expression on RE2 (`re2js`).

## Tests

The expected results in `test/fixtures` come directly from Argo CD v3.6.7 or its Go libraries.
See the fixture README for recording instructions and [`oracles/`](oracles/README.md) for the reference programs.

Run `npm test` with Git, GnuPG, Helm, Kustomize, and curl. Set the variables below to enable additional checks.

| For | Set | Takes |
| --- | --- | --- |
| tests on a real cluster, which create and delete namespaces of their own | `KUBECONFIG_TEST=<kubeconfig>` | 5 minutes |
| `test/e2e`, which compares 112 deployments and needs the cluster for itself | also `TESTDATA=<argo-cd>/test/e2e/testdata` | 11 minutes |
| other random cases than the recorded ones | `SEED=<number>`, and the oracles | |

`KUBECONFIG_TEST=<kubeconfig> node test/e2e/benchmark.ts ours 500` measures how long many applications take; with
`original` it measures `/opt/oracle/bin/argocd` in the same way.

`npm run check:package` installs the built package into an empty project and compiles the examples of the README and of
`docs/sdk.md`.
