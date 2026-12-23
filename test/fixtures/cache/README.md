# Fixtures for `src/cache`

The `*.json.gz` files hold the answers of the original (Argo CD v3.6.7) to the calls in `test/cache/original.test.ts`.
The test writes them when `RECORD=1` is set. This needs the oracle `/opt/oracle/bin/oracle-cachesrv`, a small Go program
that links the code of the original and runs it against an in-memory Redis; its source is
`/opt/oracle/core/cachesrv/main.go`.

| Files | Contents |
| --- | --- |
| `written` | Entries and messages that the original leaves in Redis, and what it reads from them |
| `read` | What the original reads from entries that we have written |
| `repo` | Entries of the repo server |
| `options` | Settings from environment variables |

`RECORD=1 node --test test/cache/original.test.ts` writes all of them. `SEED=7 node --test test/cache/original.test.ts`
tries other data without touching the files; then the original also works on the same Redis at the same time.
