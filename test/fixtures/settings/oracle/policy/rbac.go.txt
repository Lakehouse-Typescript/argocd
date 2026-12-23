package main

import (
	"encoding/json"

	"github.com/golang-jwt/jwt/v5"
	"k8s.io/client-go/tools/cache"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	applister "github.com/argoproj/argo-cd/v3/pkg/client/listers/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/server/rbacpolicy"
	"github.com/argoproj/argo-cd/v3/util/assets"
	"github.com/argoproj/argo-cd/v3/util/rbac"
)

type rbacArgs struct {
	Builtin  string
	Data     map[string]string
	Projects []*v1alpha1.AppProject
	Scopes   []string
	Requests [][]any
}

func init() {
	handlers["rbacEnforce"] = func(p json.RawMessage) (any, error) {
		a := args[rbacArgs](p)
		indexer := cache.NewIndexer(cache.MetaNamespaceKeyFunc, cache.Indexers{cache.NamespaceIndex: cache.MetaNamespaceIndexFunc})
		for _, proj := range a.Projects {
			_ = indexer.Add(proj)
		}
		enf := rbac.NewEnforcer(nil, "argocd", "argocd-rbac-cm", nil)
		claimsEnf := rbacpolicy.NewRBACPolicyEnforcer(enf, applister.NewAppProjectLister(indexer).AppProjects("argocd"))
		claimsEnf.SetScopes(a.Scopes)
		enf.SetClaimsEnforcerFunc(claimsEnf.EnforceClaims)
		if err := enf.SetBuiltinPolicy(a.Builtin); err != nil {
			return nil, err
		}
		enf.SetDefaultRole(a.Data["policy.default"])
		enf.SetMatchMode(a.Data["policy.matchMode"])
		if err := enf.SetUserPolicy(rbac.PolicyCSV(a.Data)); err != nil {
			return nil, err
		}
		results := make([]string, len(a.Requests))
		for i, r := range a.Requests {
			if claims, ok := r[0].(map[string]any); ok {
				r[0] = jwt.MapClaims(claims)
			}
			if err := enf.EnforceErr(r...); err != nil {
				results[i] = err.Error()
			}
		}
		return results, nil
	}
	handlers["builtinPolicy"] = func(json.RawMessage) (any, error) { return assets.BuiltinPolicyCSV, nil }
	handlers["validatePolicy"] = func(p json.RawMessage) (any, error) {
		return nil, rbac.ValidatePolicy(args[string](p))
	}
	handlers["projectPolicies"] = func(p json.RawMessage) (any, error) {
		proj := args[v1alpha1.AppProject](p)
		return proj.ProjectPoliciesString(), nil
	}
}
