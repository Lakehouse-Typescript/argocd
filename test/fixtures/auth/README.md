# Fixtures of the login and session tests

Unlike most fixtures, these files hold the inputs as well as the answers of the original (Argo CD v3.6.7): keys and
signatures are new each time that they are made. The keys and passwords in them are used nowhere else. The tests set the
clock to the time of the recording.

| File | Contents | Recorded by |
| --- | --- | --- |
| `logins` | Logins with random settings, scripted providers and callbacks | `sso.test.ts` |
| `tokens`, `changed-tokens`, `algorithms`, `key-sets`, `rotation` | Tokens of providers: claims, broken ones, all algorithms, odd keys | `tokens.test.ts` |
| `local-tokens`, `credentials`, `passwords`, `sessions`, `dex-sessions` | Sessions of local users, projects and providers, and where the token of a request is found | `sessions.test.ts` |
| `dex-config` | The configuration for Dex | `dex.test.ts` |
| `encryption` | Encrypted values of both sides | `building-blocks.test.ts` |
| `created-certificates`, `key-pairs` | What Go says about the certificates that we create, and about pairs that do not fit | `test/settings/key-pair.test.ts` |

`RECORD=1 node --test test/auth/<file>` writes them, and `SEED=<number>` compares other random cases.
`test/fixtures/settings/README.md` describes the oracle that both need.
