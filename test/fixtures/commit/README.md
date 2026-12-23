# Fixtures for `src/commit`

The `*.json.gz` files hold the answers of the original (Argo CD v3.6.7) to the calls in the tests. The tests write them
when `RECORD=1` is set. This needs `oracle-hydrator`, see [oracles](../../../oracles/README.md).

| File | Contents | Recorded by |
| --- | --- | --- |
| `manifests` | `manifest.yaml` for lists of manifests | `RECORD=1 node --test test/commit/manifest-yaml.test.ts` |
| `metadata` | `hydrator.metadata`, `README.md` and commit messages | `RECORD=1 node --test test/commit/metadata.test.ts` |
| `root` | Files written into directories with links | `RECORD=1 node --test test/commit/root-directory.test.ts` |
| `requests` | Commits, notes and errors after sequences of requests | `RECORD=1 node --test test/commit/random-requests.test.ts` |

All dates in `requests` are fixed, so both implementations make commits with the same ids. The errors contain texts of
Git, which may change with its version.
