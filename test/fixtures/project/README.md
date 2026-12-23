# Fixtures of the project tests

The `*.json.gz` files hold what the original (Argo CD v3.6.7) does. `test/fixtures/settings/README.md` describes the
oracle that is needed to record them.

| File | Contents | Recorded by |
| --- | --- | --- |
| `windows`, `matches`, `permits`, `validate`, `tokens`, `applications` | Answers for random sync windows, projects and applications | `RECORD=1 node --test test/project/fuzz.test.ts` |
| `projects`, `names` | Projects with what they inherit, and valid names | `RECORD=1 node --test test/project/app-project.test.ts` |
| `role-tokens`, `events` | Tokens of roles, and Kubernetes events | `RECORD=1 node --test test/project/roles.test.ts` |
| `validate-repositories` | Requests to the repo server and conditions | `RECORD=1 node --test test/project/validate-repositories.test.ts` |
| `go-tests`, `argo-tests` | All calls of the Go functions below in the unit tests of the original, with their results | see below |

The last two make the tables of the Go tests our tests. To write them again, let
`policy-record` write down the calls, see [oracles](../../../oracles/README.md):

```sh
export ARGO_CD=<checkout of the original> RECORDER=/opt/oracle/bin/policy-record OUT=<empty directory>
oracles/policy-record/record.sh project-go-tests $PWD/oracles/policy-record/state-v1alpha1.go.txt '(AppProject|AppProjectSpec|SyncWindows|InlineSyncWindow|SourceIntegrity|OrphanedResourcesMonitorSettings)\..*|validateGroupName|validateRoleName|validatePolicy|isValidAction|isValidObject|globMatch' pkg/apis/application/v1alpha1
oracles/policy-record/record.sh project-argo-tests '' 'FilterBy.*|FilterAppSets.*|MatchesNameFilter|parseName|ParseFromQualifiedName|ParseInstanceName|AppInstanceName|InstanceNameFromQualified|IsValid.*|mergeVirtualProject|GetRefSources|GetSyncedRefSources|NormalizeSource|NormalizeApplicationSpec|validateSource.*|GetPermittedRepos.*|GetAppVirtualProject|ValidateManagedByURL|IncludeResource|ContainsSyncResource|RBACName|IsNamespaceEnabled|NamespaceNotPermittedError' util/argo util/security
RECORDED_CALLS=$OUT node --test test/project/go-tests.test.ts test/project/go-argo-tests.test.ts
```
