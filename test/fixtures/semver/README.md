# Semantic version fixtures

`results.jsonl` holds what `github.com/Masterminds/semver/v3` v3.4.0, the library Argo CD uses, says about the
versions and constraints in `inputs.json`. The inputs contain the ones from the library's own tests.

A line with `v` is a version: its normal form `s` or the error `e`, and `c`, its order (`<`, `=`, `>`) relative to
every valid version before it. A line with `q` is a constraint: its normal form `s` or the error `e`; `m`, one digit
for each version in `against` that says whether it satisfies the constraint; `i`, the same with pre-releases
included; and `r`, the reasons for the first and for the last version that does not.

To regenerate, copy `main.go.txt` to `main.go` in an empty directory and run:

```sh
go mod init oracle && go get github.com/Masterminds/semver/v3@v3.4.0
go run . /path/to/inputs.json /path/to/results.jsonl
```
