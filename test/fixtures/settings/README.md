# Fixtures of the settings tests, and how to record those of projects, policies and logins

The `*.json.gz` files hold the answers of the original (Argo CD v3.6.7) to the calls in the tests. The tests write them
when `RECORD=1` is set, and compare new random cases with the original when `SEED=<number>` is set:

```sh
RECORD=1 node --test test/settings/database.test.ts   # always a whole file: its tests share their random numbers
SEED=7 node --test test/settings/database.test.ts
```

| File | Contents | Recorded by |
| --- | --- | --- |
| `clusters`, `repositories` | Results of random operations, and the secrets after them | `database.test.ts` |
| `cluster-hashes`, `sanitized`, `secret-names` | Hashes, views without credentials and names of secrets | `database.test.ts` |
| `getters`, `filter`, `server`, `oidc-config` | Values of all settings for random ConfigMaps and secrets | `settings.test.ts` |
| `certificates`, `gpg-keys` | Results of random operations on trusted certificates, host keys and GnuPG keys | `trust.test.ts` |

`subjects.pem` was written by `subjects.sh`: certificates with unusual subjects and kinds of keys.

## The oracle

Recording needs `oracle-policy`, see [oracles](../../../oracles/README.md). An overlay lets it set the clock.

`policy-record` is another program there: it changes Go functions so that they write down their calls while the unit
tests of the original run. `test/fixtures/project/README.md` shows how it is used.

Tests that need a real cluster are skipped unless `KUBECONFIG_TEST` names a kubeconfig. They create and delete the
namespace `settings-live`.
