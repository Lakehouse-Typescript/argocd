# Argo CD deployment and SDK guide

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Test cluster](#connect-a-test-cluster) · [SDK](#use-it-from-a-program) · [Deployment timeouts](#bound-a-deployment-wait)

## Local checks

Build the CLI using the [checkout steps](README.md#try-it).

For a local ApplicationSet check, run the following from the same checkout.
It exercises source control requests, pagination and cancellation against
local fixtures. Git LFS is also useful for the full Git client suite.

```sh
node --import ./test/setup.mjs --test test/applicationset/scm-http.test.ts
```

### Connect a test cluster

For the deployment example, select a test cluster in your kubeconfig.
Check the active context before installing the Argo CD resources.

```sh
kubectl config current-context
node dist/cli/main.js serve --install
```

The command installs the Argo CD resource definitions and default settings in the test cluster.
The server and controllers run on your machine. Keep this terminal open. In a second terminal
in the checkout, print the initial password and use it to sign in as `admin` at http://127.0.0.1:8080.

```sh
node dist/cli/main.js admin initial-password -n argocd
```

Deploy the guestbook in the web UI or use the CLI below. The final command waits for the application to sync and become healthy.

```sh
node dist/cli/main.js login 127.0.0.1:8080 --plaintext --username admin
node dist/cli/main.js app create guestbook \
  --repo https://github.com/argoproj/argocd-example-apps \
  --path guestbook --dest-server https://kubernetes.default.svc --dest-namespace default --sync-policy auto
node dist/cli/main.js app wait guestbook
```

Helm charts and Kustomize directories need `helm` and `kustomize` on the path.

## Use it from a program

```sh
archive="$(pwd)/$(npm pack --silent)"
cd /path/to/your/application
npm install "$archive"
```

Use `ArgoCd` to run the controllers and server in one process. This example uses the active kubeconfig and installs the Argo CD resources in the selected cluster.

```ts
import { ArgoCd } from 'argocd-typescript';

const argocd = await ArgoCd.start({ install: true });
const client = argocd.client();

await client.applications.create({
  upsert: true,
  application: {
    metadata: { name: 'guestbook' },
    spec: {
      project: 'default',
      source: {
        repoURL: 'https://github.com/argoproj/argocd-example-apps',
        path: 'guestbook',
        targetRevision: 'HEAD',
      },
      destination: { server: 'https://kubernetes.default.svc', namespace: 'default' },
      syncPolicy: { automated: { prune: true } },
    },
  },
});
const application = await client.waitForApplication('guestbook');
console.log(application.status?.sync?.revision, 'is deployed. Look at', argocd.url);

await argocd.close();
```

`ArgoCdClient` calls any Argo CD server, this one or the original:

```ts
import { ArgoCdClient, isArgoError } from 'argocd-typescript';

const client = new ArgoCdClient({
  server: 'https://argocd.example.com',
  token: process.env['ARGOCD_AUTH_TOKEN'] ?? '',
});
try {
  await client.applications.sync({ name: 'guestbook', prune: true });
  await client.waitForApplication('guestbook', { timeoutMs: 120_000 });
} catch (error) {
  if (isArgoError(error, 'PERMISSION_DENIED')) console.error('Use a token with sync access to guestbook.');
  else throw error;
} finally {
  await client.close();
}
```

Every error has a `code`, both classes work with `await using`, and all kinds and messages have types.
[docs/sdk.md](docs/sdk.md) has more examples.

## Deploy alongside Argo CD

Use the [installation guide](docs/installation.md) to build the image and install it with upstream manifests. You can pair the TypeScript repository server with the upstream controller, or connect the upstream client to this server.

## Compatibility checks and benchmarks

The compatibility suite uses Argo CD as its reference. Recorded responses and side-by-side runs cover these cases.

- 112 deployments on a real cluster with both controllers and both repository servers. The suite also runs four
  additional scenarios for observation because their results vary across reference runs.
- comparison, sync, health, RBAC, ApplicationSets, notifications, hydration and the API, method by method.
- every command of the client, with its output and its exit status.
- language support for Lua, jq, Jsonnet, Go templates, expr and Go YAML.

The [deployment benchmark](test/e2e/benchmark.ts) measures 500 applications and 2,500 objects in a single repository.
The cluster shares four CPU cores.

| Operation | Argo CD time | TypeScript time | Argo CD CPU seconds | TypeScript CPU seconds |
| --- | --- | --- | --- | --- |
| deploy everything | 115 s | 109 s | 237 | 40 |
| deploy a commit that changes everything | 147 s | 96 s | 361 | 32 |
| hard refresh | 21 s | 21 s | 21 | 14 |

In this run, the controller and repository server used up to 1,240 MiB with Argo CD and 465 MiB with the TypeScript implementation. The TypeScript repository server alone used about 1.5 times the CPU of the upstream repository server.

Start with a disposable cluster for a local evaluation. The
[Argo CD compatibility guide](docs/differences.md) covers API extensions,
observability, authentication, and the integrations verified with protocol simulators.

## Bound a deployment wait

A client `timeoutMs` of 5,000 bounds each single-response attempt, including
the initial application read. `client.waitForApplication("guestbook",
{ timeoutMs: 60000, signal })` gives the whole read and watch loop one minute.
The first applicable deadline wins. Reconnecting a watch uses the time left.

Caller cancellation raises `ABORTED` with the signal reason as its cause.
`TIMEOUT` means the wait expired. Inspect the application's sync and health
status to decide whether the deployment needs attention. Both outcomes leave
the deployment running in Argo CD.

## Read an application from a remote server

Use the client entry point with a server URL and a token that can read the application.

```ts
import { ArgoCdClient } from 'argocd-typescript/client';

const token = process.env['ARGOCD_TOKEN'];
if (!token) throw new Error('Set ARGOCD_TOKEN');
await using client = new ArgoCdClient({
  server: 'https://argocd.example.com',
  token,
});
const app = await client.applications.get({ name: 'guestbook' });
console.log(app.status?.sync?.status);
```

## Narrow caught errors

Import `isArgoError` from `argocd-typescript` or `argocd-typescript/errors`.

With `isArgoError(error, 'NOT_FOUND')`, TypeScript narrows
`error.code` to `'NOT_FOUND'`. Passing several codes narrows it to
their union. Calling `isArgoError(error)` keeps the full code type.

## Check repository cache reuse

Concurrent callers can share a reference lookup. The cache tests count
requests, exercise expiration and show which manifest inputs change the cache
key.

```sh
npm ci
node --import ./test/setup.mjs --test test/repo/cache.test.ts
```
