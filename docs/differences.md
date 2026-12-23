# Differences from Argo CD v3.6.7

Everything here is known. If you find a difference that is not on this list, it is a mistake.

## Not there

| What | What happens instead |
| --- | --- |
| Extensions of the user interface (`extensions.js`) | They are ignored. Proxy extensions of the API work. |
| Tracing with OpenTelemetry | The flags are accepted, and a warning is logged. |
| `pprof` addresses | They do not exist. |
| Some metrics: `argocd_kubectl_transport_*`, exec plugins, certificate rotation, DNS, `go_*`, `controller_runtime_*` | Metrics named `nodejs_*` describe the process. |
| Validation of manifests in the client for clusters older than Kubernetes 1.25 | The API server validates. |
| HTTP/2 to the API server of a cluster | HTTP/1.1 is used, with several connections. |
| AWS SSO, `login_session` and MFA profiles; `external_account` files of Google with AWS, executables or certificates; Azure with `.pfx` files or interactive logins | The login fails with a message that says so. Keys, roles, web identities, metadata servers and workload identities work. |
| Credential helpers for anonymous listing of OCI tags | The listing fails. |
| `verifyResult`, the older form of signature verification | It is ignored. `sourceIntegrity` and GnuPG keys work. |

## Not tried

These parts have tests against stand-ins that follow the documented protocol, not against the real thing:

- logins with an identity provider other than Dex;
- Git over SSH to a real server;
- AWS, Google Cloud and Azure accounts;
- GitHub, GitLab, Bitbucket, Azure DevOps, Gitea and AWS CodeCommit as generators of ApplicationSets and as senders of
  webhooks;
- the services of notifications, such as Slack, Teams, PagerDuty and mail servers;
- Windows and macOS.

## Stricter for safety

**API server**

- Patches are limited to 3 MiB, 10,000 operations and 10 MiB of copied data. Messages of a terminal are limited to 1 MiB.
- A terminal ends when its token is revoked or its user loses the right to it. Only the token in the cookie counts.
- Directories of static files are not listed.
- Headers with the identity of a user cannot be removed on the way to a proxy extension with `Connection`.
- Secrets of webhooks are read for each request, and all signatures are compared in constant time. Large payloads are
  refused as in the original.

**Repo server**

- URLs, revisions and paths that start with `-` never reach the command line of a tool as options.
- Only `https`, `http`, `ssh`, `git` and `file` addresses can be listed.
- Clones are in a private directory, not in `/tmp/_argocd-repo`.
- Passwords are removed from the URLs in metrics, errors and the metadata of hydrated branches.
- Hydrated files are never written into `.git`.

**Client**

- Files with secrets, such as exports, kubeconfigs and manifests being edited, can only be read by their owner.
- `logout` does not follow redirects with the token. The help does not show values of `--auth-token` and `--header` that
  come from the environment.
- `admin import --prune` stops before it deletes anything when the backup does not have the main ConfigMaps. An export
  that fails does not leave half a file.
- Names of plugins cannot contain a path.

**Controllers**

- ApplicationSets: requests to SCM providers have a time limit of 60 seconds, follow pages on the same host only, and read
  at most 10,000 pages. Tokens never appear in messages.
- Notifications: errors name only the origin of a URL, since the rest is often secret. Invalid mail addresses and paths
  with `..` are refused. Requests have a time limit of 30 seconds.
- Dex: configuration files are private, secrets are masked in the log, and an invalid new configuration is reported while
  the old one stays.

**Everywhere**

- Expressions of users (Lua, templates, jq, Jsonnet, regular expressions, globs) have a budget of steps. The original has
  a time limit for some of them.

## Errors where the original crashes or is silent

- Calls without the needed message, patches that remove too much, actions that return nothing, and a non-numeric
  `ARGOCD_GIT_ATTEMPTS_COUNT` make the original panic. Here they are errors such as `InvalidArgument`.
- `app create -f` with broken YAML, a context without a server, unknown validation groups, unknown kinds in a backup and a
  missing `--kubeconfig` are errors.
- `rbac validate` prints the reason why a policy is invalid.
- When the desired state cannot be normalized, the application is `Unknown` instead of wrongly `Synced`.
- A kind whose definition is deleted while the controller reads the cluster does not stop the comparison of everything
  else.

## Order and timing

- Where the original goes through a Go map, its order is random. Here it is always the same: actions, equally named
  applications, generated names, notifications, YAML of the client.
- An operation that was interrupted goes on as soon as the controller is back, not after the next refresh.
- Changes of clusters, projects, certificates, known hosts and webhook secrets apply without a restart or a refresh.
- `watch` calls have no gap after the list, and never miss a deletion.
- Reasons for a refresh in the log are worded more simply.

## In detail

**Applications**

- A deletion that does not cascade removes all finalizers that would cascade.
- The API does not write health that it has inferred back to the application.
- The finalizers of hooks before and after a deletion change in one patch. If the cluster of an application no longer
  exists, its finalizers are only dropped when that is certain, not after any error.
- Status writes are patches and are left out when nothing changed.
- JSON merge patches are used for custom kinds when ignored fields are respected in a sync.

**ApplicationSets**

- The leader is elected with a lease in the namespace of the settings.
- `pathsExist: []` counts as not set. Values without a type are merged in matrix and merge generators.
- `--cache-sync-period` has no effect.

**Notifications**

- Processing is sorted by name. Closing waits up to 10 seconds for messages that are being sent.
- `Retry-After` is honoured for at most 60 seconds. Google Pub/Sub is called with REST; NATS over WebSockets does not work.

**Source hydrator**

- A failure is stored with its revision, so that the same commit is not tried in a loop.
- At most 20 renderings run at a time.
- The metric `argocd_commitserver_userinfo_request_duration_seconds` is missing.

**Cache**

- Fields of JSON are sorted. Both sides read what the other has written.
- Commands fail at once while Redis is gone, instead of waiting.

**Client**

- Some messages about failed connections are worded differently, and a few lines of the log are missing.
- `admin cluster stats` leaves out rows without values that belong to other shards.
- The browser for a login opens once the client is ready for the answer.
- Plugins without a `#!` line run with `/bin/sh`.

**User interface**

- It is a new user interface, not a copy. It can do what the original can, except for extensions.
- On phones, resources are a list unless the graph is chosen.
- A rollback turns automated sync off first, as the API demands it.
- Custom styles (`ui.cssurl`) and the banner work. Styles written for the original's class names do not fit.

**Mistakes of the original that are not repeated**

- `ARGOCD_SERVER_METRICS_LISTEN_ADDRESS` works.
- `--oidc-cache-expiration` and `--login-attempts-expiration` are accepted, and have no effect in either.
- The first input into a terminal is not lost.

**In one process (`serve` and `ArgoCd`)**

- Extension scripts are not loaded from `/tmp/extensions`, where any user of a machine could put them.
- The cache is in memory. Dex does not run; configure `oidc.config` for single sign-on.
