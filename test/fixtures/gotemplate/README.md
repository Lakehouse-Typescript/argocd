# Go template fixtures

Templates with the output or the error of Go 1.27.5 (`text/template`, Sprig v3.3.0, and the functions of Argo CD
v3.6.7). `test/gotemplate/fixtures.test.ts` expects the same results from `src/gotemplate`.

| File                | Cases                                                                                |
| ------------------- | ------------------------------------------------------------------------------------ |
| `language.jsonl`    | syntax, control structures, builtins, options, delimiters, error positions           |
| `printf.jsonl`      | every verb and flag on every kind of value                                           |
| `sprig.jsonl`       | every sprig function with ordinary and unusual arguments                             |
| `dates.jsonl`       | layouts, durations, time zones and the methods of `time.Time`                        |
| `argocd.jsonl`      | ApplicationSet functions, their unit tests' templates, and notification helpers      |
| `go-tests.jsonl`    | the templates and formats in Go's own tests of `text/template` and `fmt`              |
| `sprig-tests.jsonl` | the templates in sprig's own tests                                                   |
| `random.jsonl`      | generated expressions and generated token sequences                                  |

Every line is a JSON object. A line with only `data` sets the data of the cases that follow. The other lines are
cases; `oracle/cases-main.go.txt` describes their fields. The results depend neither on the clock nor on random
numbers; `test/gotemplate/crypto.test.ts` and `test/gotemplate/time.test.ts` cover the functions that do.

## Regenerating

The program in `oracle/` runs the templates of the files it is given and writes the results back into them. To add
a case, add a line with `t` (and what else it needs) and run the program:

```sh
mkdir -p /tmp/oracle/cases && cd /tmp/oracle
R=/path/to/argocd-typescript/test/fixtures/gotemplate
cp $R/oracle/go.mod.txt go.mod
for f in main argocd notify; do cp $R/oracle/cases-$f.go.txt cases/$f.go; done
go mod tidy && go build -o cases-bin ./cases
( ulimit -v 6000000; ./cases-bin $R/*.jsonl )
```

Keep the memory limit: Go has no budget for templates, and prints a map that contains itself until the memory is
used up.

## Time zones

`src/gotemplate/zones.ts` holds the names of the time zones and their abbreviations from the tzdata in the Go
distribution. To renew it after a Go update, with `oracle/zones-main.go.txt` as `zones/main.go`:

```sh
go run ./zones > zones.jsonl
cp $R/oracle/zones-generate.mjs.txt generate.mjs
node generate.mjs zones.jsonl > /path/to/argocd-typescript/src/gotemplate/zones.ts
```
