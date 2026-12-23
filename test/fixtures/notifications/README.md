# Fixtures for `src/notifications`

The `*.json.gz` files hold the answers of the original (Argo CD v3.6.7 with its notifications engine) to the calls in
the tests. The tests write them when `RECORD=1` is set. This needs the oracle `/opt/oracle/bin/oracle-notifications`, a
Go program that links the code of the original; its source is `/opt/oracle/core/notifications`, and `build.sh` there
builds it. It sends all notifications through a proxy of its own, which records the requests.

| Files | Contents | Recorded by |
| --- | --- | --- |
| `config` | Settings in ConfigMaps and Secrets, new and old ones | `RECORD=1 node --test test/notifications/config.test.ts` |
| `destinations` | Subscriptions in settings and annotations | `RECORD=1 node --test test/notifications/destinations.test.ts` |
| `triggers` | Conditions of triggers | `RECORD=1 node --test test/notifications/triggers.test.ts` |
| `templates` | Rendered templates for all services | `RECORD=1 node --test test/notifications/templates.test.ts` |
| `catalog` | The triggers and templates of the catalog | `RECORD=1 node --test test/notifications/catalog.test.ts` |
| `state` | The annotation that remembers what was sent | `RECORD=1 node --test test/notifications/state.test.ts` |
| `services`, `aws-sqs` | The requests of the services | `RECORD=1 node --test test/notifications/services.test.ts test/notifications/aws-sqs.test.ts` |
| `email`, `nats` | The conversations with SMTP and NATS servers | `RECORD=1 node --test test/notifications/email.test.ts test/notifications/nats.test.ts` |
| `controller`, `sync-status` | What the controller sends, stores, counts and logs | `RECORD=1 node --test test/notifications/controller.test.ts` |
| `tools` | The commands `argocd admin notifications` | `RECORD=1 node --test test/notifications/tools.test.ts` |

`catalog.yaml` is a copy of `notifications_catalog/install.yaml` from the original. `github-app.pem` is a key that was
made for these tests (`openssl genrsa -traditional 2048`); it gives access to nothing.
