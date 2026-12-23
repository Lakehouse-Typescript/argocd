# Fixtures of the command line client

What the original `argocd` v3.6.7 does with the cases in `test/cli`. The tests run our client with the same arguments,
environment, files and server answers, and compare status, output, calls and the local configuration.

- `NAME.json.gz`: outcomes for the cases in `test/cli/NAME.test.ts`, in their order, with the time of the recording. The
  hash of the cases tells when the file is out of date.
- `commands.json.gz`: all commands of the original with their flags and help texts, for `help.test.ts`.
- `client.crt`, `client.key`: a certificate for tests, made for nothing else:
  `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout client.key -out client.crt -days 36500 -subj /CN=client.example.com -addext subjectAltName=DNS:localhost,IP:127.0.0.1`

## Recording again

This needs the original program at `/opt/oracle/bin/argocd`.

```sh
RECORD=1 node --test test/cli/app-read.test.ts # after a change of its cases
SEED=7 node --test test/cli/app-read.test.ts   # other random cases; the fixture stays as it is
```

`commands.json.gz` comes from `commands-oracle.go.txt`, a Go program that walks through the commands of the original. Put
it as `main.go` into a Go module that has the requirements of the original's `go.mod` and replaces
`github.com/argoproj/argo-cd/v3` and `github.com/argoproj/argo-cd/gitops-engine/v3` with a checkout of v3.6.7. Then:

```sh
go run . | gzip -9 > test/fixtures/cli/commands.json.gz
```
