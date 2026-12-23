# Contributing

## Commands

```sh
npm ci
npm run lint        # Biome: lint and formatting
npm run typecheck
npm test            # unit and conformance tests, no cluster needed
npm run build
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

Behaviour is checked against the original Argo CD v3.6.7, not against our own output. Fixtures under
`test/fixtures` were produced by the original (or by the Go library it uses) and each fixture directory has a
README that says how to regenerate it.
