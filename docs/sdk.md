# The SDK

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[Connect](#connect) · [Services](#services) · [Sync a rendered chart](#sync-a-rendered-chart) · [Watch and read logs](#watch-and-read-logs) · [Errors](#errors) · [Run Argo CD in a program](#run-argo-cd-in-a-program)

Import `ArgoCdClient` from `argocd-typescript` to connect to a server. Your editor shows parameter types and documentation as you write each call.

## Connect

```ts
import { ArgoCdClient } from 'argocd-typescript';

// The address decides about encryption. A path is the root path of a server behind a proxy.
const client = new ArgoCdClient({ server: 'http://localhost:8080' });
await client.login('admin', 'the password');

const { username } = await client.sessions.getUserInfo({});
console.log(username);
await client.close();
```

Authenticate programs with an account token or a project role token. `token` can be a function, which is
asked before each call. A server with a certificate of its own needs `tls: { ca }`.

In TypeScript, and in Node.js 24, `await using` closes a client at the end of its block:

```ts
import { ArgoCdClient } from 'argocd-typescript';

async function names(server: string, token: string): Promise<string[]> {
  await using client = new ArgoCdClient({ server, token });
  const { items } = await client.applications.list({ projects: ['default'] });
  return items.map(({ metadata }) => metadata.name ?? '');
}
console.log(await names('https://argocd.example.com', process.env['ARGOCD_AUTH_TOKEN'] ?? ''));
```

## Services

| Property | What it is for |
| --- | --- |
| `applications` | create, change, sync, roll back and delete applications; their resources, events, logs and manifests |
| `applicationSets` | ApplicationSets, and what they would generate |
| `projects` | projects, their roles, tokens and sync windows |
| `repositories`, `repositoryCredentials` | repositories, what is in them, and credentials for many of them |
| `clusters` | clusters to deploy to |
| `accounts`, `sessions` | users, passwords, tokens and permissions |
| `certificates`, `gpgKeys` | trust in repositories and in signatures |
| `notifications`, `settings`, `version` | what the server is configured for |

The methods are those of the gRPC API of Argo CD, and so are the names of fields.

## Sync a rendered chart

For an application with manual sync, use a client with sync and override access.
Pass a Helm template stream or an array of rendered YAML and JSON files to
`prepareSyncManifests`. It expands Kubernetes lists in order, keeps 64-bit
integers exact and returns one JSON string per resource.

```ts
import { readFile } from 'node:fs/promises';
import { ArgoCdClient, prepareSyncManifests } from 'argocd-typescript/client';

const rendered = await readFile('receipts.yaml', 'utf8');
const manifests = prepareSyncManifests(rendered, { appName: 'receipts', namespace: 'sales' });
await using client = new ArgoCdClient({
  server: 'https://argocd.example.com',
  token: process.env['ARGOCD_AUTH_TOKEN'] ?? '',
});
await client.applications.sync({ name: 'receipts', manifests });
```

The default uses annotation tracking. The destination namespace supplies
the tracking ID for each resource that omits `metadata.namespace`. Set
`trackingMethod`, `appLabelKey` and `installationID` to match custom
installation settings. Use `dryRun: true` on the sync request to preview changes.

## Watch and read logs

What streams is an `AsyncIterable`. Leave the loop to end the call:

```ts
import { ArgoCdClient } from 'argocd-typescript';

const client = new ArgoCdClient({
  server: 'https://argocd.example.com',
  token: process.env['ARGOCD_AUTH_TOKEN'] ?? '',
});

for await (const { type, application } of client.applications.watch({ projects: ['default'] })) {
  console.log(type, application.metadata.name, application.status?.health?.status);
  if (type === 'DELETED') break;
}

const logs = client.applications.podLogs({
  name: 'guestbook',
  kind: 'Deployment',
  group: 'apps',
  resourceName: 'guestbook-ui',
  namespace: 'default',
  tailLines: 100,
});
for await (const { podName, content } of logs) console.log(podName, content);

await client.close();
```

## Errors

Everything that is thrown is an `ArgoError` with a `code`; those of calls are of its subclass `RpcError`.

```ts
import { ArgoCdClient, isArgoError } from 'argocd-typescript';

const client = new ArgoCdClient({ server: 'http://localhost:8080', timeoutMs: 10_000 });
try {
  await client.applications.get({ name: 'guestbook', project: ['default'] });
} catch (error) {
  if (isArgoError(error, 'NOT_FOUND')) console.log('There is no such application.');
  else if (isArgoError(error, 'UNAUTHENTICATED')) console.log('Log in first.');
  else throw error;
} finally {
  await client.close();
}
```

Include `project` to distinguish a missing application from an access restriction. When the caller omits
the project, the server returns `PERMISSION_DENIED` for absent applications to protect other projects’ privacy.

Calls take `{ signal, timeoutMs }` as their second argument. An aborted call throws `ABORTED`, and one that takes too
long throws `TIMEOUT`.

## Run Argo CD in a program

`ArgoCd.start` is what `argocd serve` uses. It suits tests and tools that need the real thing for a moment:

```ts
import { ArgoCd, createLogger } from 'argocd-typescript';

const argocd = await ArgoCd.start({
  install: true,
  namespace: 'argocd-test',
  port: 0, // any free one
  disableAuth: true,
  notifications: false,
  controller: { statusWorkers: 4, resyncMs: 60_000 },
  logger: createLogger({ level: 'warn' }),
});
try {
  const client = argocd.client();
  const { items } = await client.clusters.list({});
  console.log(argocd.url, items[0]?.info?.serverVersion);
} finally {
  await argocd.close();
}
```

Give each instance and each in-cluster installation a separate namespace. If `start` detects an existing
installation in the namespace, it stops before launching another instance.
