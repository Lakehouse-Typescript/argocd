# Fixtures for `src/hydrator`

The `*.json.gz` files hold what the original (Argo CD v3.6.7) does in the made-up worlds of the tests: which statuses it
stores, what it asks for, and what it sends to the commit server. The tests write them when `RECORD=1` is set. This
needs the oracle `/opt/oracle/bin/oracle-hydrator`; see [the fixtures of the commit server](../commit/README.md).

| File | Contents | Recorded by |
| --- | --- | --- |
| `decisions` | Whether an application needs hydration, and why | `RECORD=1 node --test test/hydrator/random-worlds.test.ts` |
| `hydrations` | Hydrations of groups of applications | the same |

A time such as `@3` means three minutes ago.
