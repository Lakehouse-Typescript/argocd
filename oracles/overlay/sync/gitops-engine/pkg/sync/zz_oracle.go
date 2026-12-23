package sync

import (
	"time"

	"github.com/go-logr/logr"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	clientset "k8s.io/apiextensions-apiserver/pkg/client/clientset/clientset"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"

	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/sync/common"
	kubeutil "github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
)

// NewOracleContext creates a sync context on top of simulated clients.
func NewOracleContext(revision string, rec ReconciliationResult, dyn dynamic.Interface, disco discovery.DiscoveryInterface, kubectl kubeutil.Kubectl, ops kubeutil.ResourceOperations, namespace string, modified map[kubeutil.ResourceKey]bool, opts ...SyncOpt) SyncContext {
	ext, err := clientset.NewForConfig(&rest.Config{Host: "http://127.0.0.1:1"})
	if err != nil {
		panic(err)
	}
	ctx := &syncContext{
		revision: revision, resources: groupResources(rec), hooks: rec.Hooks, config: &rest.Config{}, rawConfig: &rest.Config{},
		dynamicIf: dyn, disco: disco, extensionsclientset: ext, kubectl: kubectl, resourceOps: ops, namespace: namespace,
		log: logr.Discard(), validate: true, startedAt: time.Now(), syncRes: map[string]common.ResourceSyncResult{},
		clientSideApplyMigrationManager: common.DefaultClientSideApplyMigrationManager, enableClientSideApplyMigration: true,
		permissionValidator: func(_ *unstructured.Unstructured, _ *metav1.APIResource) error { return nil },
	}
	for _, opt := range opts {
		opt(ctx)
	}
	if modified != nil {
		ctx.applyOutOfSyncOnly = true
		ctx.modificationResult = modified
	}
	return ctx
}

// OracleKubectl is a kubectl that brings its own sync context.
type OracleKubectl interface {
	OracleContext(revision string, rec ReconciliationResult, config *rest.Config, namespace string, opts []SyncOpt) SyncContext
}
