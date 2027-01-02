# Argo CD for TypeScript - GitOps for Kubernetes deployments in Node.js

Keep Kubernetes applications in sync with their definitions in Git. Run the server, controllers and web UI in Node.js, or connect to an existing server with the TypeScript SDK. This implementation follows [Argo CD v3.6.7](https://github.com/argoproj/argo-cd).

Node.js 22.18+ · [`argocd-typescript` on npm](https://www.npmjs.com/package/argocd-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/argocd/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/argocd/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

<a id="try-it"></a>

## Quick start

Build the CLI locally and run the client version check. The output identifies both the Argo CD release and the TypeScript package.

```sh
git clone https://github.com/Lakehouse-Typescript/argocd.git
cd argocd
npm ci
npm run build
node dist/cli/main.js --help
node dist/cli/main.js version --client --short
```

The version check runs offline. In `argocd: v3.6.7+argocd.0.2.0`, the first version (`v3.6.7`) identifies Argo CD and the second (`0.2.0`) identifies the TypeScript package.

## Deploy a sample application

Run `kubectl config current-context` to confirm you’ve selected your test cluster. The [guestbook walkthrough](https://github.com/Lakehouse-Typescript/argocd/blob/main/GUIDE.md#connect-a-test-cluster) installs the resource definitions in that cluster and starts the controllers and web UI on your machine.

Use the [SDK](docs/sdk.md) to read application status, trigger a sync or [wait for a deployment](https://github.com/Lakehouse-Typescript/argocd/blob/main/GUIDE.md#bound-a-deployment-wait) with a time limit.

## Command line

Use `node dist/cli/main.js app --help` to find the commands for comparing and syncing applications. The shorter `--version` flag reports the local build, and `version --client --short` prints the client version in Argo CD format.

[Installation](docs/installation.md) · [Deployment guide](https://github.com/Lakehouse-Typescript/argocd/blob/main/GUIDE.md) · [Compatibility](docs/differences.md) · [Contributing](https://github.com/Lakehouse-Typescript/argocd/blob/main/CONTRIBUTING.md)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `argocd`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `argocd` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/argocd" --version
```
