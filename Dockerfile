# One image for all programs, for amd64 and arm64. It takes the place of quay.io/argoproj/argocd in the manifests of
# Argo CD, except for two things: see manifests/.
ARG UBUNTU_IMAGE=docker.io/library/ubuntu:26.04
ARG NODE_IMAGE=docker.io/library/node:24-trixie-slim
ARG DEX_IMAGE=ghcr.io/dexidp/dex:v2.46.0

FROM ${NODE_IMAGE} AS node

FROM ${DEX_IMAGE} AS dex

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

# Versions and checksums are those of Argo CD v3.6.7.
FROM ${UBUNTU_IMAGE} AS tools
ARG HELM_VERSION=4.3.3
ARG KUSTOMIZE_VERSION=5.8.3
ARG GIT_LFS_VERSION=3.8.1
RUN apt-get update && apt-get install --no-install-recommends -y ca-certificates curl
WORKDIR /tools
COPY docker/checksums.txt docker/download.sh ./
RUN ./download.sh "https://get.helm.sh/helm-v${HELM_VERSION}-linux-ARCH.tar.gz" helm
RUN ./download.sh "https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize/v${KUSTOMIZE_VERSION}/kustomize_v${KUSTOMIZE_VERSION}_linux_ARCH.tar.gz" kustomize
RUN ./download.sh "https://github.com/git-lfs/git-lfs/releases/download/v${GIT_LFS_VERSION}/git-lfs-linux-ARCH-v${GIT_LFS_VERSION}.tar.gz" git-lfs

FROM ${UBUNTU_IMAGE}
LABEL org.opencontainers.image.source="https://github.com/Lakehouse-Typescript/argocd-typescript" \
      org.opencontainers.image.description="Argo CD in TypeScript" \
      org.opencontainers.image.licenses="Apache-2.0"

RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install --no-install-recommends -y \
      ca-certificates connect-proxy git gpg gpg-agent libstdc++6 openssh-client tini tzdata && \
    rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log && \
    groupadd --gid 999 argocd && \
    useradd --system --uid 999 --gid argocd --home-dir /home/argocd argocd && \
    install -d -o argocd -g root -m 0775 /home/argocd && \
    install -d /app/config/ssh /app/config/tls /app/config/gpg/source && \
    install -d -o argocd -m 0700 /app/config/gpg/keys && \
    touch /app/config/ssh/ssh_known_hosts && \
    ln -s /app/config/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=dex /usr/local/bin/dex /usr/local/bin/dex
COPY --from=tools /tools/bin/ /usr/local/bin/
# A bare repository is only used when it is named, so that files of a repository cannot pretend to be one.
RUN git lfs install --skip-repo --system && git config --system safe.bareRepository explicit

COPY docker/argocd-copyutil docker/argocd-sidecar.sh /usr/local/bin/
COPY --from=build /src/package.json /src/LICENSE /src/NOTICE /usr/local/lib/argocd/
COPY --from=build /src/node_modules /usr/local/lib/argocd/node_modules
COPY --from=build /src/assets /usr/local/lib/argocd/assets
COPY --from=build /src/dist /usr/local/lib/argocd/dist
RUN chmod 0755 /usr/local/lib/argocd/dist/cli/main.js && \
    for name in argocd argocd-server argocd-application-controller argocd-applicationset-controller \
      argocd-repo-server argocd-cmp-server argocd-commit-server argocd-dex argocd-notifications \
      argocd-git-ask-pass argocd-k8s-auth argocd-typescript; do \
      ln -s ../lib/argocd/dist/cli/main.js "/usr/local/bin/$name"; \
    done

ENV USER=argocd HOME=/home/argocd NODE_ENV=production
USER 999
WORKDIR /home/argocd
ENTRYPOINT ["/usr/bin/tini", "--"]
