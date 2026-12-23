package cache

import (
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/rest"
)

// OracleStore exposes the unexported store of objects for the oracle of argocd-typescript.
type OracleStore struct{ c *clusterCache }

func NewOracleStore(populate OnPopulateResourceInfoHandler) *OracleStore {
	return &OracleStore{c: NewClusterCache(&rest.Config{}, SetPopulateResourceInfoHandler(populate))}
}

func (s *OracleStore) Set(un *unstructured.Unstructured) { s.c.setNode(s.c.newResource(un)) }
func (s *OracleStore) Delete(key kube.ResourceKey)       { s.c.onNodeRemoved(key) }

func (s *OracleStore) Resources() map[kube.ResourceKey]*Resource { return s.c.resources }
func (s *OracleStore) Namespace(name string) map[kube.ResourceKey]*Resource {
	return s.c.nsIndex[name]
}

func (s *OracleStore) Iterate(keys []kube.ResourceKey, action func(*Resource, map[kube.ResourceKey]*Resource) bool) {
	s.c.IterateHierarchyV2(keys, action)
}
