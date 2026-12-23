package controller

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"time"

	clustercache "github.com/argoproj/argo-cd/gitops-engine/v3/pkg/cache"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/sync"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/managedfields"
	"k8s.io/client-go/rest"
	kubetesting "k8s.io/client-go/testing"
	"k8s.io/kube-openapi/pkg/util/proto"
	"k8s.io/kubectl/pkg/util/openapi"

	statecache "github.com/argoproj/argo-cd/v3/controller/cache"
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	appclientset "github.com/argoproj/argo-cd/v3/pkg/client/clientset/versioned/fake"
	"github.com/argoproj/argo-cd/v3/util/argo"
	argodiff "github.com/argoproj/argo-cd/v3/util/argo/diff"
	"github.com/argoproj/argo-cd/v3/util/argo/normalizers"
	cacheutil "github.com/argoproj/argo-cd/v3/util/cache"
	appstatecache "github.com/argoproj/argo-cd/v3/util/cache/appstate"
	"github.com/argoproj/argo-cd/v3/util/db"

	"oracle/simcluster"
)

// OracleServer is the simulated cluster.
const OracleServer = "https://sim.example.com"

type oracleKubectl struct {
	kube.Kubectl
	cluster *simcluster.Cluster
	users   []string
}

func (k *oracleKubectl) OracleContext(revision string, rec sync.ReconciliationResult, config *rest.Config, namespace string, opts []sync.SyncOpt) sync.SyncContext {
	k.users = append(k.users, config.Impersonate.UserName)
	return sync.NewOracleContext(revision, rec, k.cluster.Dynamic(), k.cluster.Discovery(), k.cluster.Kubectl(), k.cluster.Operations(), namespace, nil, opts...)
}

type oracleSimLive struct {
	statecache.LiveStateCache
	cluster *simcluster.Cluster
	failure *string
}

type oracleSimCache struct {
	clustercache.ClusterCache
	cluster *simcluster.Cluster
}

type oracleNoSchema struct{ openapi.Resources }

func (oracleNoSchema) LookupResource(schema.GroupVersionKind) proto.Schema { return nil }

func (c *oracleSimCache) IsNamespaced(gk schema.GroupKind) (bool, error) { return c.cluster.IsNamespaced(gk) }
func (c *oracleSimCache) GetGVKParser() *managedfields.GvkParser          { return nil }
func (c *oracleSimCache) GetOpenAPISchema() openapi.Resources             { return oracleNoSchema{} }

func (l *oracleSimLive) GetVersionsInfo(*v1alpha1.Cluster) (string, []kube.APIResourceInfo, error) {
	return "1.37", l.cluster.Resources(), nil
}
func (l *oracleSimLive) IsNamespaced(_ *v1alpha1.Cluster, gk schema.GroupKind) (bool, error) {
	return l.cluster.IsNamespaced(gk)
}
func (l *oracleSimLive) GetClusterCache(*v1alpha1.Cluster) (clustercache.ClusterCache, error) {
	return &oracleSimCache{cluster: l.cluster}, nil
}
func (l *oracleSimLive) GetManagedLiveObjs(*v1alpha1.Cluster, *v1alpha1.Application, []*unstructured.Unstructured) (map[kube.ResourceKey]*unstructured.Unstructured, error) {
	if *l.failure != "" {
		return nil, errors.New(*l.failure)
	}
	return l.cluster.Live(), nil
}

func oracleObjects(raw []json.RawMessage) (r []*unstructured.Unstructured, err error) {
	for _, data := range raw {
		u := &unstructured.Unstructured{}
		if err := u.UnmarshalJSON(data); err != nil {
			return nil, err
		}
		r = append(r, u)
	}
	return r, nil
}

func oracleClusterSecret() *corev1.Secret {
	return &corev1.Secret{Name: "cluster-sim", Namespace: oracleNamespace, Labels: map[string]string{"argocd.argoproj.io/secret-type": "cluster"},
		Data: map[string][]byte{"name": []byte("sim"), "server": []byte(OracleServer), "config": []byte("{}")}}
}

// OracleSync runs one operation to its end against a simulated cluster.
func OracleSync(input []byte) (any, error) {
	var q struct {
		OracleWorld
		State     v1alpha1.OperationState
		Steps     int
		Terminate int
		Change    *struct {
			Step      int
			Manifests []string
		}
	}
	if err := json.Unmarshal(input, &q); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	manager, client := oracleSettings(ctx, q.Config, oracleClusterSecret())
	argoDB := db.NewDB(oracleNamespace, manager, client)
	objects, err := oracleObjects(q.Live)
	if err != nil {
		return nil, err
	}
	cluster := simcluster.New(objects)
	kubectl := &oracleKubectl{cluster: cluster}
	live := &oracleSimLive{cluster: cluster, failure: &q.LiveError}
	var app v1alpha1.Application
	if err := json.Unmarshal(q.App, &app); err != nil {
		return nil, err
	}
	var project v1alpha1.AppProject
	if err := json.Unmarshal(q.Project, &project); err != nil {
		return nil, err
	}
	apps := appclientset.NewSimpleClientset([]runtime.Object{app.DeepCopy()}...)
	cache := appstatecache.NewCache(cacheutil.NewCache(cacheutil.NewInMemoryCache(time.Minute)), time.Minute)
	m := NewAppStateManager(argoDB, apps, &oracleRepoClient{world: &q.OracleWorld}, oracleNamespace, kubectl, nil, manager, live, nil, cache,
		time.Hour, argo.NewResourceTracking(), true, 0, false, normalizers.IgnoreNormalizerOpts{JQExecutionTimeout: time.Second})
	for range 500 {
		if _, _, _, _, _, err := m.(*appStateManager).getComparisonSettings(); err == nil {
			if _, err := argoDB.GetCluster(ctx, OracleServer); err == nil {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	state := q.State.DeepCopy()
	results := []any{}
	for step := range q.Steps {
		if q.Change != nil && step == q.Change.Step {
			for url, repo := range q.Repos {
				repo.Manifests = q.Change.Manifests
				q.Repos[url] = repo
			}
		}
		if q.Terminate > 0 && step == q.Terminate {
			state.Phase = "Terminating"
		}
		cluster.Log = nil
		kubectl.users = nil
		apps.ClearActions()
		app.Status.OperationState = state.DeepCopy()
		m.SyncAppState(ctx, &app, &project, state)
		var history []json.RawMessage
		for _, a := range apps.Actions() {
			if p, ok := a.(kubetesting.PatchAction); ok {
				history = append(history, p.GetPatch())
			}
		}
		sort.Strings(cluster.Log)
		objects := map[string]any{}
		for key, object := range cluster.Live() {
			objects[key.String()] = object.Object
		}
		results = append(results, plain(map[string]any{"objects": objects, "state": state, "log": cluster.Log, "users": kubectl.users, "history": history}))
		if state.Phase.Completed() {
			break
		}
		cluster.Advance()
	}
	return results, nil
}

// OracleKeepIgnored runs normalizeTargetResources on pairs of objects.
func OracleKeepIgnored(input []byte) (any, error) {
	var q struct {
		Pairs          []struct{ Live, Target json.RawMessage }
		Ignores        []v1alpha1.ResourceIgnoreDifferences
		LabelKey       string
		TrackingMethod string
	}
	if err := json.Unmarshal(input, &q); err != nil {
		return nil, err
	}
	config, err := argodiff.NewDiffConfigBuilder().
		WithDiffSettings(q.Ignores, nil, false, normalizers.IgnoreNormalizerOpts{}).
		WithTracking(q.LabelKey, q.TrackingMethod).WithNoCache().Build()
	if err != nil {
		return nil, err
	}
	cr := &comparisonResult{diffConfig: config}
	object := func(raw json.RawMessage) *unstructured.Unstructured {
		if len(raw) == 0 {
			return nil
		}
		u := &unstructured.Unstructured{}
		if err := u.UnmarshalJSON(raw); err != nil {
			panic(err)
		}
		return u
	}
	for _, p := range q.Pairs {
		cr.reconciliationResult.Live = append(cr.reconciliationResult.Live, object(p.Live))
		cr.reconciliationResult.Target = append(cr.reconciliationResult.Target, object(p.Target))
	}
	targets, err := normalizeTargetResources(oracleNoSchema{}, cr)
	if err != nil {
		return nil, err
	}
	r := []any{}
	for _, t := range targets {
		if t == nil {
			r = append(r, nil)
		} else {
			r = append(r, t.Object)
		}
	}
	return r, nil
}
