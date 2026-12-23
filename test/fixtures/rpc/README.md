# Fixtures of the gRPC and REST tests

What the original (Argo CD v3.6.7 with its versions of gRPC-Go, grpc-gateway and gogo/protobuf) answers to the calls in
the tests. The tests write the files themselves when `RECORD=1` is set, and `SEED=7` compares other random cases with the
original without changing a file.

| File | Contents | Recorded by |
| --- | --- | --- |
| `codec.json.gz` | A random message of every type: wire format, JSON, wire format after reading the JSON | `codec.test.ts` |
| `codec-damaged.json.gz` | JSON or error for damaged messages | `codec.test.ts` |
| `codec-json.json.gz` | Wire format or error for damaged JSON | `codec.test.ts` |
| `rest-*.json.gz` | Request that reaches the service and HTTP answer, for requests to the REST gateway | `gateway.test.ts` |
| `unescape.json.gz` | Requests after the interceptor that decodes URLs | `interceptors.test.ts` |
| `reflection.json.gz` | Answers of the server reflection | `reflection.test.ts` |

```sh
RECORD=1 node --test test/rpc/codec.test.ts
SEED=7 node --test test/rpc/codec.test.ts test/rpc/gateway.test.ts
```

## The oracle

Both need `/opt/oracle/bin/oracle-rpc`, a Go program that links the generated code and the gateway of the original. The
same program writes the schema, so build it in a Go module that depends on `github.com/argoproj/argo-cd/v3`:

```sh
mkdir rpcgen && touch rpcgen/empty.s
cp <argocd-typescript>/scripts/rpc-schema-generator.go.txt rpcgen/main.go
cp <argocd-typescript>/scripts/rpc-oracle.go.txt rpcgen/oracle.go
cp <argocd-typescript>/scripts/rpc-gateway-oracle.go.txt rpcgen/gateway.go
go build -mod=mod -o /opt/oracle/bin/oracle-rpc ./rpcgen
```

With a new version of Argo CD, `oracle-rpc <argo-cd> <argocd-typescript>` writes `assets/rpc-schema.json`,
`assets/rpc-descriptors.json`, `src/rpc/messages.ts` and `src/rpc/services.ts`; run `npx biome check --write src/rpc`
afterwards.

`original.test.ts` has no fixtures. It runs the real `argocd` CLI against our server and our client against the real repo
server, and is skipped without `/opt/oracle/bin/argocd` (or the binary in `ARGOCD`) and `/usr/bin/redis-server`.
