# Argo CD for TypeScript — Kubernetes GitOps server and CLI

Keep Kubernetes applications in sync with Git. Run the Argo CD server, controllers and web UI in Node.js, or connect to an existing server through the TypeScript SDK. This implementation follows [Argo CD v3.6.7](https://github.com/argoproj/argo-cd).

Node.js 22.18+ · [`argocd-typescript` on npm](https://www.npmjs.com/package/argocd-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/argocd/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/argocd/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

<a id="try-it"></a>

## Quick start

With Git installed, build the CLI and check its version locally.

```sh
git clone https://github.com/Lakehouse-Typescript/argocd.git
cd argocd
npm ci
npm run build
node dist/cli/main.js --help
node dist/cli/main.js version --client --short
```

The version command runs offline. It prints the Argo CD version and the TypeScript package version, such as `argocd: v3.6.7+argocd.0.2.0`.

## Deploy a sample application

Choose a test cluster and check the active kubeconfig context with `kubectl config current-context`. The [guestbook walkthrough](https://github.com/Lakehouse-Typescript/argocd/blob/main/GUIDE.md#connect-a-test-cluster) installs the resource definitions in that cluster and starts the controllers and web UI on your machine.

Use the [SDK](docs/sdk.md) to read application status, trigger a sync or [wait for a deployment](https://github.com/Lakehouse-Typescript/argocd/blob/main/GUIDE.md#bound-a-deployment-wait) with a time limit.

[Installation](docs/installation.md) · [Deployment guide](https://github.com/Lakehouse-Typescript/argocd/blob/main/GUIDE.md) · [Compatibility](docs/differences.md) · [Contributing](https://github.com/Lakehouse-Typescript/argocd/blob/main/CONTRIBUTING.md)
