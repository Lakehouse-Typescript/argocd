# Fixtures for `src/cloud` and `argocd-k8s-auth`

The files hold what the original (Argo CD v3.6.7) does in the cases of the tests. The tests write them when `RECORD=1`
is set. This needs the original program at `/opt/oracle/bin/argocd`; it only talks to servers that the tests start on
this machine.

| File | Contents | Recorded by |
| --- | --- | --- |
| `aws-logins.json` | Signed URLs or errors of `argocd-k8s-auth aws`, and what it asked STS, containers and instances | `RECORD=1 node --test test/cloud/aws-logins.test.ts` (takes about 3 minutes) |
| `google-logins.json` | Tokens or errors of `argocd-k8s-auth gcp`, and its requests | `RECORD=1 node --test test/cloud/google-logins.test.ts` |
| `azure-logins.json` | Tokens or errors of `argocd-k8s-auth azure`, and its requests | `RECORD=1 node --test test/cloud/azure-logins.test.ts` |
| `k8s-auth.json` | Help and errors of the program | `RECORD=1 node --test test/programs/k8s-auth.test.ts` |
| `aws-ini.json` | The files and expected results in `internal/ini/testdata/valid` of the Go module `github.com/aws/aws-sdk-go-v2/config` v1.33.4 | `RECORD=1 AWS_SDK=<directory of the module> node --test test/cloud/aws-ini.test.ts` |

All keys, secrets and tokens in these files are throwaway examples that were made up for the tests. They open nothing.
The signatures in `aws-logins.json` are made with them, for the time in `X-Amz-Date` and, in some cases, for a server at
`127.0.0.1:18765`.
