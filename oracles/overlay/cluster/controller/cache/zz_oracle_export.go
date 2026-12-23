package cache

import (
	"sort"
	"strings"

	clustercache "github.com/argoproj/argo-cd/gitops-engine/v3/pkg/cache"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	"github.com/argoproj/argo-cd/v3/util/argo/normalizers"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// OraclePopulate exposes the unexported function for the oracle of argocd-typescript.
func OraclePopulate(un *unstructured.Unstructured, customLabels []string) map[string]any {
	res := &ResourceInfo{}
	populateNodeInfo(un, res, customLabels)
	hash, _ := generateManifestHash(un, nil, nil, normalizers.IgnoreNormalizerOpts{})
	return map[string]any{
		"info": res.Info, "images": res.Images, "networking": res.NetworkingInfo,
		"pod": res.PodInfo, "node": res.NodeInfo, "hash": hash,
	}
}

// OracleHierarchy replays changes and tells for every object its owners, its application and what is below it.
// Objects named "leaf…" are not descended into.
func OracleHierarchy(steps []struct {
	Set    map[string]any `json:"set"`
	Delete []string       `json:"delete"`
}) []any {
	store := clustercache.NewOracleStore(func(un *unstructured.Unstructured, _ bool) (any, bool) {
		return &ResourceInfo{AppName: un.GetLabels()["app"]}, false
	})
	for _, step := range steps {
		if step.Set != nil {
			store.Set(&unstructured.Unstructured{Object: step.Set})
		} else {
			store.Delete(kube.NewResourceKey(step.Delete[0], step.Delete[1], step.Delete[2], step.Delete[3]))
		}
	}
	text := func(k kube.ResourceKey) string { return k.Group + "/" + k.Kind + "/" + k.Namespace + "/" + k.Name }
	result := []any{}
	for key, res := range store.Resources() {
		owners := []string{}
		for _, o := range res.OwnerRefs {
			owners = append(owners, o.APIVersion+"/"+o.Kind+"/"+o.Name+"/"+string(o.UID))
		}
		sort.Strings(owners)
		visits := []string{}
		store.Iterate([]kube.ResourceKey{key}, func(r *clustercache.Resource, _ map[kube.ResourceKey]*clustercache.Resource) bool {
			visits = append(visits, text(r.ResourceKey()))
			return !strings.HasPrefix(r.Ref.Name, "leaf")
		})
		sort.Strings(visits)
		result = append(result, map[string]any{
			"key": text(key), "owners": owners, "visits": visits, "app": getApp(res, store.Namespace(key.Namespace)),
		})
	}
	sort.Slice(result, func(i, j int) bool {
		return result[i].(map[string]any)["key"].(string) < result[j].(map[string]any)["key"].(string)
	})
	return result
}

// OracleIsRetryable exposes the unexported function.
func OracleIsRetryable(err error) bool { return isRetryableError(err) }
