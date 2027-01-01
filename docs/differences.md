# Argo CD v3.6.7 compatibility

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[Choosing integrations](#choosing-integrations) · [Protocol test coverage](#protocol-test-coverage) · [Security controls](#security-controls) · [Input validation and recovery](#input-validation-and-recovery) · [Order and timing](#order-and-timing) · [In detail](#in-detail)

## Choosing integrations

| Task | Configuration and behavior |
| --- | --- |
| Extend the API | Use proxy extensions. The built-in UI skips `extensions.js`. |
| Monitor the server | Use `nodejs_*` process metrics. Tracing stays off and the server logs a warning for OpenTelemetry tracing flags. The server omits `pprof` endpoints. |
| Plan dashboards | Use the Node.js metrics in place of `go_*` and `controller_runtime_*`. The metrics set excludes `argocd_kubectl_transport_*`, exec plugins, certificate rotation and DNS. |
| Validate manifests on Kubernetes versions before 1.25 | The API server validates the manifests. |
| Connect to a cluster | The client uses several HTTP/1.1 connections to the API server. |
| Authenticate to cloud services | Use keys, roles, web identities, metadata servers or workload identities. Sign-in rejects AWS SSO, `login_session` and MFA profiles, Google `external_account` files with AWS, executables or certificates, and Azure `.pfx` or interactive logins. |
| List OCI tags anonymously | Omit credential helpers for anonymous listings. |
| Verify signatures | Configure `sourceIntegrity` and GnuPG keys. The server ignores the legacy `verifyResult` field. |

## Protocol test coverage

These checks use simulators that follow the documented protocols. Verify each integration in your deployment environment.

- logins with an identity provider other than Dex;
- Git over SSH to a real server;
- AWS, Google Cloud and Azure accounts;
- GitHub, GitLab, Bitbucket, Azure DevOps, Gitea and AWS CodeCommit as generators of ApplicationSets and as senders of
  webhooks;
- the services of notifications, such as Slack, Teams, PagerDuty and mail servers;
- Windows and macOS.

## Security controls

**API server**

- Each patch supports up to 3 MiB, 10,000 operations and 10 MiB of copied data. Each terminal message can contain up to 1 MiB.
- A terminal ends when its token is revoked or its user loses the right to it. Only the token in the cookie counts.
- Static files are served by path with directory listings disabled.
- Proxy extensions retain user identity headers even when the client names them in `Connection`.
- Secrets of webhooks are read for each request, and all signatures are compared in constant time. Large payloads are
  refused as in the original.

**Repo server**

- The repo server protects command-line tools from interpreting URLs, revisions and paths starting with `-` as options.
- Only `https`, `http`, `ssh`, `git` and `file` addresses can be listed.
- The repo server keeps clones in a private directory outside `/tmp/_argocd-repo`.
- Passwords are removed from the URLs in metrics, errors and the metadata of hydrated branches.
- Hydration confines file writes to the working tree and protects the `.git` directory.

**Client**

- Files with secrets, such as exports, kubeconfigs and manifests being edited, can only be read by their owner.
- `logout` sends the token only to the original endpoint. Help text hides `--auth-token` and `--header` values supplied through the environment.
- `admin import --prune` verifies the main ConfigMaps in the backup before deleting any resources. Exports publish only complete files.
- Use a plain plugin name with all path components omitted.

**Controllers**

- ApplicationSets follow up to 10,000 pages on the same SCM host, with a 60-second request timeout. Messages keep tokens private.
- Notification diagnostics show only the URL origin. Use valid email addresses and paths free of `..` segments. Requests have a 30-second timeout.
- Dex keeps configuration files private and masks secrets in logs. It retains the working configuration while reporting validation errors in a proposed update.

**Everywhere**

- Expressions of users (Lua, templates, jq, Jsonnet, regular expressions, globs) have a budget of steps. The original has
  a time limit for some of them.

## Input validation and recovery

- The API reports invalid requests, including missing messages, oversized removals in patches, empty action results and a non-numeric `ARGOCD_GIT_ATTEMPTS_COUNT`.
- The CLI checks YAML for `app create -f`, server addresses in contexts, validation groups, backup kinds and the `--kubeconfig` path.
- `rbac validate` explains which policy rule needs attention.
- The controller reports `Unknown` when normalization fails and keeps comparing other resources if a kind disappears during a cluster read.

## Order and timing

- Actions, applications with equal names, generated names, notifications and CLI YAML follow a stable order across runs.
- Interrupted operations resume as soon as the controller returns.
- Changes to clusters, projects, certificates, known hosts and webhook secrets apply immediately.
- `watch` continues from the listed resource version, including deletions during the handoff.
- Logs give concise reasons for each refresh.

## In detail

**Applications**

- Non-cascading deletion clears every finalizer that triggers a cascade.
- The API presents inferred health in its response and keeps the stored application intact.
- A single patch updates pre-delete and post-delete hook finalizers. The controller drops cluster-related finalizers only after confirming cluster removal.
- Status changes use patches. Unchanged status skips the write.
- JSON merge patches are used for custom kinds when ignored fields are respected in a sync.

**ApplicationSets**

- The leader is elected with a lease in the namespace of the settings.
- An empty `pathsExist: []` uses the default behavior. Matrix and merge generators combine untyped values.
- The controller ignores `--cache-sync-period`.

**Notifications**

- Processing is sorted by name. Closing waits up to 10 seconds for messages that are being sent.
- Notifications honor `Retry-After` for up to 60 seconds. Use REST for Google Pub/Sub and the native NATS transport for NATS.

**Source hydrator**

- The hydrator records the revision of each failed attempt and resumes when the revision changes.
- At most 20 renderings run at a time.
- For dashboard portability, exclude `argocd_commitserver_userinfo_request_duration_seconds` from the hydrator panel.

**Cache**

- Fields of JSON are sorted. Both sides read what the other has written.
- The client reports Redis connection failures immediately.

**Client**

- The client uses its own wording for connection errors and prints a shorter log.
- `admin cluster stats` skips empty rows from other shards.
- The browser for a login opens once the client is ready for the answer.
- Plugins default to `/bin/sh` unless a `#!` line selects the interpreter.

**User interface**

- The built-in interface covers Argo CD workflows. Use proxy extensions for custom integrations. The interface skips UI extension scripts.
- On phones, resources are a list unless the graph is chosen.
- A rollback turns automated sync off first, as the API demands it.
- Configure the banner and `ui.cssurl` for custom branding. Target this interface’s CSS classes when adapting an existing stylesheet.

**Server settings and terminals**

- Set `ARGOCD_SERVER_METRICS_LISTEN_ADDRESS` to choose the metrics listener address.
- Both implementations accept `--oidc-cache-expiration` and `--login-attempts-expiration` for compatibility and ignore their values.
- The terminal preserves input from the first keystroke.

**In one process (`serve` and `ArgoCd`)**

- Single-process mode skips extension scripts in the shared `/tmp/extensions` directory.
- The cache runs in memory. Single-process mode uses `oidc.config` for single sign-on and leaves Dex off.
