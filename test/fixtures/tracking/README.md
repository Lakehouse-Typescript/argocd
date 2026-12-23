# Fixtures for `src/tracking`

The answers of the original (Argo CD v3.6.7) to the calls in `test/tracking/tracking.test.ts`: tracking ids that are
read (`parse`), names that are cut (`truncate`), and objects with tracking labels and annotations (`objects`). The test
writes them with `RECORD=1 node --test test/tracking/tracking.test.ts`. This needs the oracle
`/opt/oracle/bin/oracle-repo`, a small Go program that links the code of the original; its source is
`/opt/oracle/core/repo/main.go`.
