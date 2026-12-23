# Installation in a cluster

The image has all programs of Argo CD under the names of the original, and Git, Git LFS, Helm, Kustomize, GnuPG and Dex.
The manifests in [`manifests/`](../manifests) are those of Argo CD v3.6.7 with this image and two small patches.

## Build the image

There is no published image yet. Build it, and push it to a registry that the cluster can read:

```sh
docker build -t registry.example.com/argocd-typescript:0.1.0 .
docker push registry.example.com/argocd-typescript:0.1.0
```

## Install

```sh
cd manifests
kustomize edit set image quay.io/argoproj/argocd=registry.example.com/argocd-typescript:0.1.0
kubectl create namespace argocd
kubectl apply --namespace argocd --server-side --force-conflicts --kustomize .
kubectl --namespace argocd rollout status deployment/argocd-server
```

The first password of the account `admin` is in the secret `argocd-initial-admin-secret`:

```sh
argocd-typescript admin initial-password --namespace argocd
```

Other kinds of installation work in the same way: replace the address in `kustomization.yaml` with that of
`ha/install.yaml`, `namespace-install.yaml` or `core-install.yaml` of the original.

The Helm chart of the community starts Dex with a copy of the `argocd` program inside the image of Dex, which does not
have Node.js. Set `dex.image` to this image, `dex.initContainers` to nothing and the command to
`/usr/local/bin/argocd-dex rundex`, or switch Dex off.

## Change over from the original, and back

Both use the same objects in the cluster and the same data in Redis, so nothing has to be converted:

1. Make a backup: `argocd admin export --namespace argocd > backup.yaml`.
2. Apply the manifests above over the installation of v3.6.7. The pods are replaced one after another.
3. To go back, apply the manifests of the original again.

You can also change one part at a time, for example only the image of `argocd-repo-server`. Never run two application
controllers for the same applications.

Upgrade an older Argo CD to v3.6.7 first, following the notes of the original.

## Sidecars with plugins

Sidecars for config management plugins run `/var/run/argocd/argocd-cmp-server`, as with the original. The init container
`copyutil` puts it there, together with Node.js. So the image of a sidecar needs glibc and libstdc++, as images based on
Debian, Ubuntu or Fedora have them; Alpine does not work. For such an image, install Node.js in it and start
`/var/run/argocd/lib/argocd-cmp-server` with it.

## Without a cluster of its own

`argocd-typescript serve` runs everything in one process outside the cluster, with your kubeconfig. It is made for
trying things out, for development and for tests:

```sh
argocd-typescript serve --install --port 8080
```

It refuses to start while an application controller runs in the same namespace. It listens on this machine only; with
`--address 0.0.0.0` it encrypts connections. There is no Dex; for single sign-on configure `oidc.config`.

## Single programs

```sh
argocd-typescript argocd-repo-server --help
```

runs one part on its own. All flags and environment variables have the names of the original.
`ARGOCD_BINARY_NAME=argocd-repo-server` and a symbolic link with the name of the program work, too.
