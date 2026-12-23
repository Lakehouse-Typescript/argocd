# Fixtures for `src/repo`

The `*.json.gz` files hold the answers of the original (Argo CD v3.6.7) to the calls in the tests. The tests write them
when `RECORD=1` is set, for example `RECORD=1 node --test test/repo/generate.test.ts`. This needs, in `/opt/oracle/bin`:

- `oracle-repo`, see [oracles](../../../oracles/README.md),
- `helm` v4.3 and `kustomize` v5.8.3,
- `git-verify-wrapper.sh` from `hack/` of the original.

| Files | Contents | Recorded by |
| --- | --- | --- |
| `generate-*` | Manifests for the sources in `testdata`, and errors | `generate.test.ts` |
| `app-directories`, `directories`, `escaping-links`, `value-files` | Checks of paths, and errors | `files.test.ts` |
| `inline-values`, `overrides`, `plugin-parameters`, `substitute` | Settings in sources, build variables | `source.test.ts` |
| `errors` | Status and text of calls that fail | `errors.test.ts` |
| `service-changes`, `-details`, `-files*`, `-manifests`, `-revisions`, `-several-sources` | Answers of a whole repo server for the Git repositories that the test creates | `server-git.test.ts` |
| `service-dependencies`, `-helm`, `-helm-oci`, `-oci` | The same for charts and images from `package-server.ts` | `server-packages.test.ts` |

In the answers, `@fixtures@` stands for the directory of the test and `@server@` for the address of the package server.

`testdata` holds copies of test data of the original, as far as a test needs it:

| Directory | Origin |
| --- | --- |
| `reposerver` | `reposerver/repository/testdata` |
| `helm` | `util/helm/testdata` |
| `kustomize` | `util/kustomize/testdata` |
| `files` | `util/io/files/testdata` |
| `plugin` | `cmpserver/plugin/testdata` |
