# Webhooks

Answers of the original to the cases in `test/webhook`: what its handler returns for a request, which applications it
refreshes, and which of its metrics change.

The oracle is `/opt/oracle/core/appserver` (built as `/opt/oracle/bin/oracle-appserver`). To record the answers again:

```sh
RECORD=1 node --test test/webhook/*.test.ts
```
