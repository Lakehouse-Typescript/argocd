# Argo CD for TypeScript — Kubernetes GitOps

Deploy applications from Git and keep Kubernetes clusters in sync with an Argo CD server written in TypeScript. Run the controllers, server, web UI, and CLI together or embed the client in your application. The implementation follows the objects, settings, and APIs of [Argo CD v3.6.7](https://github.com/argoproj/argo-cd).

Node.js 22.18.0+ · [Ecosystem][lh-hub]

[Quick start](#try-it) · [Deployment timeouts](#bound-a-deployment-wait) · [Features](https://github.com/Lakehouse-Typescript/argocd/blob/main/FEATURES.md) · [Client](#use-it-from-a-program) · [License](#license)

## Try it

The installed command is `argocd`. Its aliases are `argocd-ts` and `argocd-typescript`.

Use Node.js 22.18 or newer and Git. Build the CLI from a fresh checkout
and check the available commands locally.

```sh
git clone https://github.com/Lakehouse-Typescript/argocd.git
cd argocd
npm ci
npm run build
node dist/cli/main.js --help
node dist/cli/main.js version --client --short
```

The version command runs offline. It prints the Argo CD version followed by
the TypeScript package version, for example `argocd: v3.6.7+argocd.0.2.0`.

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

## Replace the original in a cluster

All programs of the original are here under their names, with the same flags, environment variables, ports and metrics.
[docs/installation.md](docs/installation.md) shows how to build the image and install it with the manifests of the
original, and how to change over from the original and back. They share all state, so you can also mix them: our
repo server with the original controller, or the original client with our server.

## How close it is to the original

The compatibility suite uses Argo CD as its reference. Recorded responses and side-by-side runs cover these cases.

- 112 deployments on a real cluster with both controllers and both repository servers. The suite also runs four
  additional scenarios for observation because their results vary across reference runs.
- comparison, sync, health, RBAC, ApplicationSets, notifications, hydration and the API, method by method;
- every command of the client, with its output and its exit status;
- the languages inside: Lua, jq, Jsonnet, Go templates, expr and the YAML of Go.

The [deployment benchmark](test/e2e/benchmark.ts) measures 500 applications and 2,500 objects in a single repository.
The cluster shares four CPU cores.

| Operation | Argo CD time | TypeScript time | Argo CD CPU seconds | TypeScript CPU seconds |
| --- | --- | --- | --- | --- |
| deploy everything | 115 s | 109 s | 237 | 40 |
| deploy a commit that changes everything | 147 s | 96 s | 361 | 32 |
| hard refresh | 21 s | 21 s | 21 | 14 |

The controller and the repo server took up to 1,240 MiB of memory with the original, and up to 465 MiB with this. The
repo server alone uses about half as much CPU again as that of the original.

Start with a disposable cluster when evaluating version 0.1.0. The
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

## License

Licensed under Apache-2.0. [NOTICE](NOTICE) credits the original works. This project is independently maintained
and unaffiliated with the Argo project.

[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
