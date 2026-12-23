package controller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	clustercache "github.com/argoproj/argo-cd/gitops-engine/v3/pkg/cache"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	"google.golang.org/grpc"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/managedfields"
	"k8s.io/client-go/kubernetes/fake"

	statecache "github.com/argoproj/argo-cd/v3/controller/cache"
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	appclientset "github.com/argoproj/argo-cd/v3/pkg/client/clientset/versioned/fake"
	"github.com/argoproj/argo-cd/v3/reposerver/apiclient"
	"github.com/argoproj/argo-cd/v3/util/argo"
	"github.com/argoproj/argo-cd/v3/util/argo/normalizers"
	cacheutil "github.com/argoproj/argo-cd/v3/util/cache"
	appstatecache "github.com/argoproj/argo-cd/v3/util/cache/appstate"
	"github.com/argoproj/argo-cd/v3/util/db"
	utilio "github.com/argoproj/argo-cd/v3/util/io"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

const oracleNamespace = "argocd"

type OracleRepo struct {
	Manifests  []string
	Revision   string
	SourceType string
	Error      string
	Problems   []string
	Changes    bool
	Resolved   string
}

type OracleWorld struct {
	App           json.RawMessage
	Project       json.RawMessage
	Config        map[string]string
	Repos         map[string]OracleRepo
	Live          []json.RawMessage
	LiveError     string
	ClusterScoped []string
	Unknown       []string
}

type OracleStep struct {
	Revisions       []string
	Sources         []v1alpha1.ApplicationSource
	NoCache         bool
	NoRevisionCache bool
	Local           []string
	Multi           bool
	Repos           map[string]OracleRepo
	Status          *v1alpha1.ApplicationStatus
	Store           bool
}

type oracleRepoClient struct {
	apiclient.RepoServerServiceClient
	world    *OracleWorld
	requests []any
}

func (c *oracleRepoClient) NewRepoServerClient() (utilio.Closer, apiclient.RepoServerServiceClient, error) {
	return utilio.NopCloser, c, nil
}

func plain(v any) any {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	var r any
	if err := json.Unmarshal(data, &r); err != nil {
		panic(err)
	}
	return r
}

func (c *oracleRepoClient) GenerateManifest(_ context.Context, in *apiclient.ManifestRequest, _ ...grpc.CallOption) (*apiclient.ManifestResponse, error) {
	c.requests = append(c.requests, map[string]any{"generate": plain(in)})
	r, ok := c.world.Repos[in.ApplicationSource.RepoURL]
	if !ok {
		return nil, errors.New("unknown repo")
	}
	if r.Error != "" {
		return nil, errors.New(r.Error)
	}
	res := &apiclient.ManifestResponse{Manifests: r.Manifests, Revision: r.Revision, SourceType: r.SourceType}
	if r.Problems != nil {
		res.SourceIntegrityResult = &v1alpha1.SourceIntegrityCheckResult{Checks: []v1alpha1.SourceIntegrityCheckResultItem{{Name: "GIT/GPG", Problems: append([]string{}, r.Problems...)}}}
	}
	return res, nil
}

func (c *oracleRepoClient) UpdateRevisionForPaths(_ context.Context, in *apiclient.UpdateRevisionForPathsRequest, _ ...grpc.CallOption) (*apiclient.UpdateRevisionForPathsResponse, error) {
	c.requests = append(c.requests, map[string]any{"update": plain(in)})
	r := c.world.Repos[in.ApplicationSource.RepoURL]
	return &apiclient.UpdateRevisionForPathsResponse{Changes: r.Changes, Revision: r.Resolved}, nil
}

func (c *oracleRepoClient) ResolveRevision(_ context.Context, in *apiclient.ResolveRevisionRequest, _ ...grpc.CallOption) (*apiclient.ResolveRevisionResponse, error) {
	c.requests = append(c.requests, map[string]any{"resolve": map[string]any{"revision": in.AmbiguousRevision, "index": in.SourceIndex}})
	return &apiclient.ResolveRevisionResponse{Revision: c.world.Repos[in.Repo.Repo].Resolved}, nil
}

type oracleLive struct {
	statecache.LiveStateCache
	world *OracleWorld
}

type oracleClusterCache struct {
	clustercache.ClusterCache
	live *oracleLive
}

func (c *oracleClusterCache) IsNamespaced(gk schema.GroupKind) (bool, error) {
	return c.live.IsNamespaced(nil, gk)
}
func (c *oracleClusterCache) GetGVKParser() *managedfields.GvkParser { return nil }

func (l *oracleLive) GetVersionsInfo(*v1alpha1.Cluster) (string, []kube.APIResourceInfo, error) {
	return "1.37", nil, nil
}

func (l *oracleLive) IsNamespaced(_ *v1alpha1.Cluster, gk schema.GroupKind) (bool, error) {
	text := gk.Group + "/" + gk.Kind
	for _, s := range l.world.ClusterScoped {
		if s == text {
			return false, nil
		}
	}
	for _, s := range l.world.Unknown {
		if s == text {
			return false, errors.New("unknown kind")
		}
	}
	return true, nil
}

func (l *oracleLive) GetClusterCache(*v1alpha1.Cluster) (clustercache.ClusterCache, error) {
	return &oracleClusterCache{live: l}, nil
}

func (l *oracleLive) GetManagedLiveObjs(_ *v1alpha1.Cluster, _ *v1alpha1.Application, _ []*unstructured.Unstructured) (map[kube.ResourceKey]*unstructured.Unstructured, error) {
	if l.world.LiveError != "" {
		return nil, errors.New(l.world.LiveError)
	}
	r := map[kube.ResourceKey]*unstructured.Unstructured{}
	for _, raw := range l.world.Live {
		u := &unstructured.Unstructured{}
		if err := u.UnmarshalJSON(raw); err != nil {
			return nil, err
		}
		r[kube.GetResourceKey(u)] = u
	}
	return r, nil
}

func oracleSettings(ctx context.Context, config map[string]string, extra ...runtime.Object) (*settings.SettingsManager, *fake.Clientset) {
	objects := append([]runtime.Object{
		&corev1.Secret{Name: "argocd-secret", Namespace: oracleNamespace, Data: map[string][]byte{"admin.password": []byte("test"), "server.secretkey": []byte("test")}},
		&corev1.ConfigMap{Name: "argocd-cm", Namespace: oracleNamespace, Labels: map[string]string{"app.kubernetes.io/part-of": "argocd"}, Data: config},
	}, extra...)
	client := fake.NewClientset(objects...)
	manager := settings.NewSettingsManager(ctx, client, oracleNamespace)
	_ = manager.ResyncInformers()
	return manager, client
}

var oracleOnce sync.Once

// OracleCompare runs CompareAppState once for each step, on the same state manager.
func OracleCompare(input []byte) (any, error) {
	var q struct {
		OracleWorld
		Steps          []OracleStep
		RefreshSeconds int
		GraceSeconds   int
	}
	if err := json.Unmarshal(input, &q); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	manager, client := oracleSettings(ctx, q.Config)
	argoDB := db.NewDB(oracleNamespace, manager, client)
	repo := &oracleRepoClient{world: &q.OracleWorld}
	live := &oracleLive{world: &q.OracleWorld}
	cache := appstatecache.NewCache(cacheutil.NewCache(cacheutil.NewInMemoryCache(time.Minute)), time.Minute)
	m := NewAppStateManager(argoDB, appclientset.NewSimpleClientset(), repo, oracleNamespace, nil, nil, manager, live, nil, cache,
		time.Duration(q.RefreshSeconds)*time.Second, argo.NewResourceTracking(), true, time.Duration(q.GraceSeconds)*time.Second, false, normalizers.IgnoreNormalizerOpts{JQExecutionTimeout: time.Second})
	for range 500 {
		if _, _, _, _, _, err := m.(*appStateManager).getComparisonSettings(); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	var results []any
	for _, step := range q.Steps {
		var app v1alpha1.Application
		if err := json.Unmarshal(q.App, &app); err != nil {
			return nil, err
		}
		var project v1alpha1.AppProject
		if err := json.Unmarshal(q.Project, &project); err != nil {
			return nil, err
		}
		if step.Status != nil {
			app.Status = *step.Status
		}
		if step.Repos != nil {
			q.Repos = step.Repos
		}
		repo.requests = nil
		app.Status.Conditions = nil
		sources := step.Sources
		if sources == nil {
			sources = app.Spec.GetSources()
		}
		res, err := m.CompareAppState(ctx, &app, &project, append([]string{}, step.Revisions...), sources, step.NoCache, step.NoRevisionCache, step.Local, step.Multi)
		if err != nil {
			results = append(results, map[string]any{"error": err.Error(), "requests": repo.requests})
			continue
		}
		var conditions []string
		for _, c := range app.Status.Conditions {
			conditions = append(conditions, fmt.Sprintf("%s: %s", c.Type, c.Message))
		}
		var managed []any
		var diffs []*v1alpha1.ResourceDiff
		for i, r := range res.managedResources {
			entry := map[string]any{
				"key":       (&kube.ResourceKey{Group: r.Group, Kind: r.Kind, Namespace: r.Namespace, Name: r.Name}).String(),
				"version":   r.Version,
				"hook":      r.Hook,
				"modified":  r.Diff.Modified,
				"live":      json.RawMessage(r.Diff.NormalizedLive),
				"predicted": json.RawMessage(r.Diff.PredictedLive),
				"status":    res.resources[i],
			}
			if r.Target != nil {
				entry["target"] = r.Target.Object
			}
			managed = append(managed, entry)
			if step.Store {
				target, _ := json.Marshal(r.Target)
				diffs = append(diffs, &v1alpha1.ResourceDiff{Group: r.Group, Kind: r.Kind, Namespace: r.Namespace, Name: r.Name, TargetState: string(target), Modified: true, ResourceVersion: r.ResourceVersion, NormalizedLiveState: `{"cached":1}`, PredictedLiveState: `{"cached":2}`})
			}
		}
		if step.Store {
			_ = cache.SetAppManagedResources(app.InstanceName(oracleNamespace), diffs)
		}
		var hooks []string
		for _, h := range res.reconciliationResult.Hooks {
			hooks = append(hooks, h.GetKind()+"/"+h.GetName())
		}
		types := res.appSourceTypes
		if !step.Multi {
			types = nil
			if res.appSourceType != "" {
				types = []v1alpha1.ApplicationSourceType{res.appSourceType}
			}
		}
		results = append(results, plain(map[string]any{
			"sync": res.syncStatus, "health": res.healthStatus, "message": res.healthMessage, "managed": managed, "conditions": conditions,
			"hooks": hooks, "preDelete": res.hasPreDeleteHooks, "postDelete": res.hasPostDeleteHooks, "changes": res.revisionsMayHaveChanges,
			"types": types, "requests": repo.requests,
		}))
	}
	return results, nil
}
