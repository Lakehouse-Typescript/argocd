# Fixtures for `src/expr`

Expressions with the results of the real [expr-lang](https://github.com/expr-lang/expr) v1.17.8, the version Argo CD
v3.6.7 embeds, built with the same version of Go (1.27.5).

`envs.json` holds the environments. Those with the key `functions` also get the functions that `functions()` in
`oracle/main.go` and `FUNCTIONS` in `test/expr/harness.ts` define. Each line of a `.jsonl` file is

```
[environment, expression, result]
[environment, expression, result, result of expr.Eval if it is different]
```

`expr.Compile`, which gives the first result, checks types and optimizes; triggers use it. `expr.Eval` does neither;
deep links use it. A result is a text with the Go types (`1` is an int, `float64(1)` a float), or `{"error": message}`.

| File                | Expressions                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `upstream.jsonl`    | All string literals in the tests of expr. Those that are no expressions test the errors. |
| `generated.jsonl`   | A sample of expr's `testdata/generated.txt` and `test/fuzz/fuzz_corpus.txt`.             |
| `systematic.jsonl`  | A sample of all functions, operators and methods with all kinds of values.               |
| `times.jsonl`       | A sample of formatting, parsing, time zones and arithmetic with times and durations.     |
| `handwritten.jsonl` | `oracle/cases.txt`: conditions from Argo CD's catalog and documentation, corner cases.   |
| `random.jsonl`      | Random nested expressions that mostly make sense, from `oracle/random_cases.py`.         |

Expressions whose result changes from run to run, mostly due to the random order of Go's maps, are left out.

## Regenerating

Copy `oracle/` to a directory outside of this repository and run there, with Go 1.27.5 and Python 3:

```sh
FIXTURES=/path/to/test/fixtures/expr
ulimit -v 6000000
export TZ=UTC
go mod tidy && go build -o exprfix . && go build -o extract ./literals
SOURCE=$(go list -m -f '{{.Dir}}' github.com/expr-lang/expr)
mkdir -p cases && ./extract $(find $SOURCE -name '*_test.go' | sort) >cases/strings.jsonl
python3 cases.py $SOURCE cases
for name in upstream generated systematic times handwritten random; do
  ./exprfix $FIXTURES/envs.json <cases/$name.jsonl >$FIXTURES/$name.jsonl
done
```

The expressions in `upstream.jsonl` and `generated.jsonl` come from expr, Copyright (c) 2018 Anton Medvedev, under the
MIT license.
