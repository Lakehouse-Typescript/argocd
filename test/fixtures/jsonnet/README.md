# Jsonnet fixtures

What go-jsonnet v0.22.0, the version Argo CD v3.6.7 embeds, does with several thousand programs.
`test/jsonnet/conformance.test.ts` and `test/jsonnet/performance.test.ts` replay them.

| File | Contents |
| --- | --- |
| `upstream.json.gz` | The test programs of go-jsonnet (`testdata`) and jsonnet (`test_suite`, `examples`) with every file they import |
| `benchmarks.json.gz` | The benchmarks of both projects, with the SHA-256 of the output and the time the Go program took |
| `std.json.gz` | Every function of the standard library with ordinary and unsuitable arguments, the operators, the syntax |
| `random.json.gz` | Random programs about objects, inheritance, functions and comprehensions |
| `std-oracle/` | The Go program that evaluates the last two, stored as text |

## Format

`upstream.json.gz` maps the name of a suite to `{ files, cases }`; the types are in
`test/jsonnet/upstream-suites.ts`. The expected results of `testdata` are the golden files of go-jsonnet itself.
Those of the other two suites were recorded with the Go program and `--max-trace 0`.

`std.json.gz` and `random.json.gz` are lists of `[program, result]`. The result is the output, `{ "error": text }`
with the complete stack trace, or `{ "crash": true }` where go-jsonnet reports an internal error.

## Regenerating

```sh
git clone --branch v0.22.0 --depth 1 --recurse-submodules https://github.com/google/go-jsonnet /tmp/go-jsonnet
(cd /tmp/go-jsonnet && go build -o /tmp/jsonnet ./cmd/jsonnet)

mkdir /tmp/std-oracle
cp test/fixtures/jsonnet/std-oracle/main.go.txt /tmp/std-oracle/main.go
cp test/fixtures/jsonnet/std-oracle/go.mod.txt /tmp/std-oracle/go.mod
(cd /tmp/std-oracle && go mod tidy && go build -o /tmp/std-oracle/std-oracle .)

node scripts/jsonnet-pack-fixtures.ts /tmp/go-jsonnet /tmp/jsonnet    # takes two minutes
node scripts/jsonnet-std-cases.ts /tmp/std-oracle/std-oracle
node scripts/jsonnet-embed-std.ts /tmp/go-jsonnet/cpp-jsonnet         # src/jsonnet/std-source.ts
```

The scripts run the Go programs with `ulimit -v 6000000`, because some of the test programs make them use memory
without end. The fixtures were made from go-jsonnet `567b61ac4a6c23546a62d79324bb4aaed6bdc941` and jsonnet
`5aec27e03a61dae06461becb95089b15fe217233`. `perf_tests/large_string_template.jsonnet` is missing because the Go program
crashes on it.

## Known differences

- Arguments and locals whose value is already known (literals, variables that have been evaluated, simple arithmetic
  on them) take no stack frames. The limit of 500 frames is the same, but some recursive programs get further before
  they reach it: `f(n - 1, x + 1)` works up to a depth of 498 instead of 248. Nothing is known to stop earlier than in
  go-jsonnet. The trace of a program that exceeds the stack can lack the innermost frame.
- Expressions in the source may be nested 500 levels deep; go-jsonnet has no such limit.
- Syntax errors in `std.parseYaml` are described in the words of another YAML parser.
- `std.removeAt` with an index out of range is an ordinary error; go-jsonnet reports an internal error.
- The arguments of `tailstrict` calls are evaluated from left to right. go-jsonnet does it in random order, which
  shows when more than one of them fails. `random.json.gz` has no such programs.
- Exceeded budgets for time, steps and memory raise a `JsonnetError` of the kind `budget`. Strings are limited to
  2^27 characters, arrays to 2^25 elements, imported files to 128 MiB.

## Licence

The programs in `upstream.json.gz` and `benchmarks.json.gz` and the source of the standard library come from
[google/go-jsonnet](https://github.com/google/go-jsonnet) and [google/jsonnet](https://github.com/google/jsonnet),
Copyright Google Inc., Apache License 2.0.
