# jq fixtures

What gojq v0.12.19, the version Argo CD v3.6.7 embeds, does with several thousand programs.
`test/jq/conformance.test.ts` replays them.

| File | Contents |
| --- | --- |
| `cli.jsonl` | The programs of gojq's own `cli/test.yaml` |
| `jq.jsonl` | The programs of jq 1.8.1's `tests/*.test` |
| `functions.jsonl` | Every builtin applied to values of every type |
| `math.jsonl` | Math functions at ordinary and extreme arguments |
| `mutations.jsonl` | Randomly damaged copies of the first two, mostly for parse errors |
| `argo.jsonl` | `del(…)` as Argo CD builds it from `jqPathExpressions`, on Kubernetes objects |

## Format

One JSON value per line. `{"i": value}` sets the input of the lines after it. Every other line is
`[program, outputs, kind?, message?]`:

- `outputs` are JSON texts, because `1.0`, `-0` and large integers do not survive `JSON.parse`;
- `kind` is `parse`, `compile`, `run` or `halt` when the program ended with an error, whose text is
  `message`, or `more` when only the first outputs were recorded.

## Regenerating

The sources come from the Go module proxy: `go mod download github.com/itchyny/gojq@v0.12.19` and
`go mod download github.com/jqlang/jq@jq-1.8.1`. Then, in a copy of `oracle/`:

```sh
go build -o jqfix .
export TZ=UTC
python3 cases.py cli GOJQ/cli/test.yaml | ./jqfix > cli.jsonl
python3 cases.py jq JQ/tests/*.test | ./jqfix > jq.jsonl
python3 cases.py functions | ./jqfix > functions.jsonl
python3 cases.py math | ./jqfix > math.jsonl
python3 cases.py mutations cli.jsonl jq.jsonl | ./jqfix > mutations.jsonl
python3 cases.py argo ARGO_CD/util/argo/testdata | ./jqfix -argo > argo.jsonl
```

`cases.py` needs PyYAML. `-argo` decodes numbers as floats, as Argo CD does. To record another
version of gojq for the same programs, feed a fixture file back in: `./jqfix < cli.jsonl`.

## Known differences

Programs whose result depends on one of these are listed in the test or left out of the fixtures.

- A float without a fraction is an integer, so `* 1.0` on a huge integer stays exact.
- `1.0` in a program prints as `1`. Numbers read by `fromjson` do keep their spelling.
- Bytes from `@base64d` that are not UTF-8 become U+FFFD.
- A regular expression may not use one group name twice.
- `exp`, `sinh` and `cosh` close to the overflow limit and logarithms of denormal numbers are exact;
  Go's assembly for amd64 is not.
- `jn` and `yn` stop at order 1,000,000.
- Dates beyond year 285 million lose precision.
- Time zone abbreviations come from `Intl` and a table; for zones that changed theirs over the years, dates
  before 1970 may show a number such as `-05` instead.
- Exceeded limits raise a `JqError` with reason `timeout` or `budget`.

The programs in `cli.jsonl` and `mutations.jsonl` come from gojq (MIT licence, © itchyny), those in
`jq.jsonl` from jq (MIT licence, © Stephen Dolan).
