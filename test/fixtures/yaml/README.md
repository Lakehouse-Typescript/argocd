# YAML fixtures

The answers of the original to the inputs of the tests in `test/yaml`: `sigs.k8s.io/yaml` v1.6.0, which contains
go-yaml v2, and `SplitYAML` of Argo CD.

- `input`, `output`: the documents and values in `yaml.test.ts`.
- `go-yaml`: the texts in `go-yaml-tables.json`.
- `streams`, `random-streams`: how the streams in `documents.test.ts` are split. The files that end in `-values` hold
  the value of each part.
- `random-*`: the random documents of `random.test.ts`.

`go-yaml-tables.json` holds the input texts of all tables in `decode_test.go` of go-yaml v2.4.4, Copyright 2011-2016
Canonical Ltd., Apache License 2.0. Texts in UTF-16 are left out, because a JavaScript string is already decoded.

To record the answers again after a change of the inputs:

```sh
RECORD=1 node --test test/yaml/*.test.ts
```

To compare other random documents, and all YAML files of an Argo CD checkout, with the original:

```sh
ARGO_CD=/path/to/argo-cd SEED=7 node --test test/yaml/*.test.ts
```

Both need the oracle, see `scripts/oracle.ts`.

To extract the tables again, copy `go-yaml-tables.go.txt` to `main.go` in an empty directory and run:

```sh
go mod init tables && go build -o tables .
./tables "$(go env GOMODCACHE)/go.yaml.in/yaml/v2@v2.4.4/decode_test.go" > go-yaml-tables.json
```
