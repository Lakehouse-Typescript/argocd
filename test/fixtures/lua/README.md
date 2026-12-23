# Lua fixtures

What gopher-lua v1.1.2 and `util/lua` of Argo CD v3.6.7 do. The tests in `test/lua` replay them.

| File | Contents |
| --- | --- |
| `programs/*.lua` | Small programs, written by hand. A line `--- name` starts a program. Those in `safe.lua` run without the standard libraries, all others with them |
| `programs.json.gz` | What the programs returned: `{file: {name: outcome}}` |
| `random.json.gz` | Generated programs with their outcomes: `[[script, outcome], …]` |
| `calls.json.gz` | Results of the calls in `test/lua/argo-calls.ts`: `{name: outcome}` |
| `conformance.json.gz` | The `health_test.yaml` and `action_test.yaml` files of `resource_customizations` and the resources they refer to, as JSON |
| `oracle/main.go` | The program that produces the outcomes |

An outcome is `{"result": …}` or `{"error": message}`. The result of a program is the list of returned values. A table is
`{"len": #t, "table": [[key, value], …]}` in the order of `pairs`, a string has one character per byte, and
`{"num": "NaN"}` stands for a number that JSON does not have.

## Regenerating

`conformance.json.gz` and the asset with the built-in scripts come from a checkout of Argo CD:

```sh
node scripts/lua-builtin-scripts.ts ARGO_CD       # assets/lua-scripts.json
node scripts/lua-conformance-fixtures.ts ARGO_CD
```

The oracle needs the dependencies of Argo CD. Build it in a new directory outside of both repositories, with a copy of
Argo CD's `go.mod` and `go.sum` in which the module has another name and Argo CD is replaced by the checkout:

```sh
sed 's|^module .*|module oracle-lua|' ARGO_CD/go.mod > go.mod && cp ARGO_CD/go.sum .
go mod edit -require github.com/argoproj/argo-cd/v3@v3.6.7 -replace github.com/argoproj/argo-cd/v3=ARGO_CD \
  -replace github.com/argoproj/argo-cd/gitops-engine/v3=ARGO_CD/gitops-engine
go build -mod=mod -o oracle ARGOCD_TYPESCRIPT/test/fixtures/lua/oracle/main.go
```

Then record the answers, or compare a number of new random programs without writing anything:

```sh
node scripts/lua-differential.ts record ./oracle
node scripts/lua-differential.ts fuzz ./oracle SEED COUNT
```

gopher-lua has no limit for memory. The script therefore runs the oracle with 6 GB of address space; do not start it
without a limit on scripts that allocate in a loop.

## Known differences

- Functions that reach the host (`os.execute`, `io.open`, `dofile`, …) raise an error, and `os.getenv` returns nil.
- `print` and `io.write` go to a hook of the caller.
- `math.random` returns other numbers.
- Scripts have limits for steps, memory, string length and nesting besides the timeout. `pcall` does not catch them.
- Where gopher-lua ends with an internal error of Go, such as a nil pointer or a slice out of range, the interpreter goes
  on with nil or raises a normal error. This concerns yielding across `pcall`, a metamethod or an iterator, yielding in a
  tail call, resuming without arguments, back references to captures that do not exist, and some assignments that read a
  register before it is set.
- The last digit of powers with a fractional exponent and of transcendental functions may differ.
- `os.date("%Z")` writes the offset for zones whose abbreviation JavaScript does not know.
- A table constructor with more than 25,550 array items and a function with more than 255 upvalues are errors. gopher-lua
  compiles them to wrong code.

The scripts and resources in `conformance.json.gz` and `assets/lua-scripts.json` come from Argo CD (Apache-2.0).
