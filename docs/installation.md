# Installation in a cluster

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

The image includes every Argo CD program under its original name, along with Git, Git LFS, Helm, Kustomize, GnuPG and Dex.
The [deployment manifests](../manifests) use Argo CD v3.6.7 as their base and include this image and two patches.

## Build the image

Build the image locally and push it to a registry your cluster can reach.

```sh
docker build -t registry.example.com/argocd:0.1.0 .
docker push registry.example.com/argocd:0.1.0
```

## Install

```sh
cd manifests
kustomize edit set image quay.io/argoproj/argocd=registry.example.com/argocd:0.1.0
kubectl create namespace argocd
kubectl apply --namespace argocd --server-side --force-conflicts --kustomize .
kubectl --namespace argocd rollout status deployment/argocd-server
```

The first password of the account `admin` is in the secret `argocd-initial-admin-secret`:

```sh
argocd admin initial-password --namespace argocd
```

Other kinds of installation work in the same way: replace the address in `kustomization.yaml` with that of
`ha/install.yaml`, `namespace-install.yaml` or `core-install.yaml` of the original.

The community Helm chart runs `argocd` inside the Dex image. This build needs Node.js, so use this image
for `dex.image`, empty the `dex.initContainers` list and set the command to `/usr/local/bin/argocd-dex rundex`.
You can also disable Dex.

## Change over from the original, and back

Both installations share Kubernetes objects and Redis data. Use the following steps to switch between them.

1. Make a backup: `argocd admin export --namespace argocd > backup.yaml`.
2. Apply the manifests above over the installation of v3.6.7. The pods are replaced one after another.
3. To go back, apply the manifests of the original again.

You can switch one component at a time, starting with the `argocd-repo-server` image, for example.
Keep exactly one application controller active for each set of applications during the transition.

Upgrade an older Argo CD to v3.6.7 first, following the notes of the original.

## Sidecars with plugins

Sidecars for config management plugins run `/var/run/argocd/argocd-cmp-server`, as with the original. The init container
`copyutil` puts it there, together with Node.js. So the image of a sidecar needs glibc and libstdc++, as images based on
Debian, Ubuntu or Fedora have them. For Alpine, install Node.js in the image and start
`/var/run/argocd/lib/argocd-cmp-server` with it.

<a id="without-a-cluster-of-its-own"></a>

## Run locally with your kubeconfig

`argocd serve` runs everything in one process outside the cluster, with your kubeconfig. It is made for
trying things out, for development and for tests:

```sh
argocd serve --install --port 8080
```

Start it in a namespace free of other application controllers. It listens locally by default and encrypts connections
with `--address 0.0.0.0`. For single sign-on, configure `oidc.config` directly with your identity provider.

## Single programs

```sh
argocd argocd-repo-server --help
```

runs one part on its own. All flags and environment variables have the names of the original.
`ARGOCD_BINARY_NAME=argocd-repo-server` and a symbolic link with the name of the program work, too.
