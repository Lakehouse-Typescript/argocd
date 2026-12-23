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

Recording needs `/opt/oracle/bin/oracle-policy`, a Go program that links the code of the original. Its source is in
`oracle/policy`; the names end in `.txt` so that Go tools leave the files alone here.

1. Create a Go module whose `go.mod` has the requirements of the original's and replaces
   `github.com/argoproj/argo-cd/v3` and `github.com/argoproj/argo-cd/gitops-engine/v3` with a checkout of v3.6.7.
2. Copy `oracle/policy` into it, without the `.txt` endings.
3. Run `ARGO_CD=<checkout> policy/overlay/build.sh /opt/oracle/bin/oracle-policy`. The checkout stays as it is: an
   overlay adds access to unexported functions and a clock that the tests can set.

`oracle/policy-record` is another program: it changes Go functions so that they write down their calls while the unit
tests of the original run. `test/fixtures/project/README.md` shows how it is used.

Tests that need a real cluster are skipped unless `KUBECONFIG_TEST` names a kubeconfig. They create and delete the
namespace `settings-live`.
