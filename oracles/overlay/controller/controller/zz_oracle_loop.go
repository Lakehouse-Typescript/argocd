package controller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	clustercache "github.com/argoproj/argo-cd/gitops-engine/v3/pkg/cache"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/client-go/rest"
	kubetesting "k8s.io/client-go/testing"
	toolscache "k8s.io/client-go/tools/cache"
	"k8s.io/client-go/util/workqueue"

	statecache "github.com/argoproj/argo-cd/v3/controller/cache"
	"github.com/argoproj/argo-cd/v3/controller/sharding"
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	appclientset "github.com/argoproj/argo-cd/v3/pkg/client/clientset/versioned/fake"
	"github.com/argoproj/argo-cd/v3/util/argo"
	"github.com/argoproj/argo-cd/v3/util/argo/normalizers"
	cacheutil "github.com/argoproj/argo-cd/v3/util/cache"
	appstatecache "github.com/argoproj/argo-cd/v3/util/cache/appstate"

	"oracle/simcluster"
)

// A queue that hands out one key and records what is added.
type oracleQueue struct {
	workqueue.TypedRateLimitingInterface[string]
	next  string
	calls *[]string
	name  string
}

func (q *oracleQueue) Get() (string, bool) { return q.next, false }
func (q *oracleQueue) Done(string)         {}
func (q *oracleQueue) Forget(string)       {}
func (q *oracleQueue) Add(item string)     { *q.calls = append(*q.calls, q.name+" "+item+" now") }
func (q *oracleQueue) AddRateLimited(item string) {
	*q.calls = append(*q.calls, q.name+" "+item+" soon")
}
func (q *oracleQueue) AddAfter(item string, d time.Duration) {
	*q.calls = append(*q.calls, fmt.Sprintf("%s %s @%d", q.name, item, round(d.Seconds())))
}

func round(seconds float64) int {
	return int(math.Round(seconds))
}

type oracleSynced struct{ toolscache.SharedIndexInformer }

func (oracleSynced) HasSynced() bool { return true }

// The live state of the simulated cluster with the parts that the loop needs too.
type oracleLoopLive struct {
	oracleSimLive
	tracking func(*unstructured.Unstructured) string
	instance func(*v1alpha1.Application) string
}

func (l *oracleLoopLive) GetManagedLiveObjs(_ *v1alpha1.Cluster, a *v1alpha1.Application, targets []*unstructured.Unstructured) (map[kube.ResourceKey]*unstructured.Unstructured, error) {
	if *l.failure != "" {
		return nil, errors.New(*l.failure)
	}
	all := l.cluster.Live()
	r := map[kube.ResourceKey]*unstructured.Unstructured{}
	for k, o := range all {
		if len(o.GetOwnerReferences()) == 0 && l.tracking(o) == l.instance(a) {
			r[k] = o
		}
	}
	for _, t := range targets {
		if o := all[kube.GetResourceKey(t)]; o != nil {
			r[kube.GetResourceKey(t)] = o
		}
	}
	return r, nil
}

func (l *oracleLoopLive) node(o *unstructured.Unstructured) v1alpha1.ResourceNode {
	gvk := o.GroupVersionKind()
	n := v1alpha1.ResourceNode{UID: string(o.GetUID()), Name: o.GetName(), Group: gvk.Group, Version: gvk.Version, Kind: gvk.Kind, Namespace: o.GetNamespace(), ResourceVersion: o.GetResourceVersion()}
	for _, ref := range o.GetOwnerReferences() {
		p := schema.FromAPIVersionAndKind(ref.APIVersion, ref.Kind)
		n.ParentRefs = append(n.ParentRefs, v1alpha1.ResourceRef{Group: p.Group, Kind: p.Kind, Version: p.Version, Name: ref.Name, UID: string(ref.UID), Namespace: o.GetNamespace()})
	}
	if h, _ := l.cluster.GetResourceHealth(o); h != nil {
		n.Health = &v1alpha1.HealthStatus{Status: h.Status, Message: h.Message}
	}
	if image, _, _ := unstructured.NestedString(o.Object, "spec", "image"); image != "" {
		n.Images = []string{image}
	}
	return n
}

func (l *oracleLoopLive) IterateHierarchyV2(_ *v1alpha1.Cluster, keys []kube.ResourceKey, action func(v1alpha1.ResourceNode, string) bool) error {
	all := l.cluster.Live()
	seen := map[kube.ResourceKey]bool{}
	var visit func(k kube.ResourceKey, app string)
	visit = func(k kube.ResourceKey, app string) {
		o := all[k]
		if o == nil || seen[k] {
			return
		}
		seen[k] = true
		if own := l.tracking(o); own != "" {
			app = own
		}
		if !action(l.node(o), app) {
			return
		}
		for ck, c := range all {
			for _, ref := range c.GetOwnerReferences() {
				if ref.UID == o.GetUID() {
					visit(ck, app)
				}
			}
		}
	}
	for _, k := range keys {
		visit(k, "")
	}
	return nil
}

func (l *oracleLoopLive) IterateResources(*v1alpha1.Cluster, func(*clustercache.Resource, *statecache.ResourceInfo)) error {
	return nil
}

func (l *oracleLoopLive) GetNamespaceTopLevelResources(_ *v1alpha1.Cluster, namespace string) (map[kube.ResourceKey]v1alpha1.ResourceNode, error) {
	r := map[kube.ResourceKey]v1alpha1.ResourceNode{}
	for k, o := range l.cluster.Live() {
		if o.GetNamespace() == namespace && len(o.GetOwnerReferences()) == 0 {
			r[k] = l.node(o)
		}
	}
	return r, nil
}

type oracleLoopStep struct {
	Do      string
	Key     string
	Level   *int
	Seconds int
	Patch   json.RawMessage
	Quiet   bool
	Repos   map[string]OracleRepo
	Codes   []int
	Verb    string
	Managed map[string]bool
	Ref     corev1.ObjectReference
	Error   string
	Objects []json.RawMessage
}

var oracleTime = regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ`)
var oracleOffset = regexp.MustCompile(`@-?\d+\b`)

// Times near to now are written as @seconds, so that answers do not depend on when they were made.
func relativeTimes(text string) string {
	now := time.Now()
	return oracleTime.ReplaceAllStringFunc(text, func(s string) string {
		t, err := time.Parse(time.RFC3339, s)
		if err != nil {
			return s
		}
		d := t.Sub(now).Seconds()
		if d > 86400 || d < -86400 {
			return s
		}
		return "@" + strconv.Itoa(round(d))
	})
}

func absoluteTimes(text string) string {
	now := time.Now()
	return oracleOffset.ReplaceAllStringFunc(text, func(s string) string {
		n, _ := strconv.Atoi(s[1:])
		return now.Add(time.Duration(n) * time.Second).UTC().Format(time.RFC3339)
	})
}

func shiftTimes(text string, seconds int) string {
	return oracleTime.ReplaceAllStringFunc(text, func(s string) string {
		t, err := time.Parse(time.RFC3339, s)
		if err != nil || time.Since(t).Abs() > 24*time.Hour {
			return s
		}
		return t.Add(-time.Duration(seconds) * time.Second).Format(time.RFC3339)
	})
}

// OracleLoop drives the queues of a real controller by hand.
func OracleLoop(input []byte) (any, error) {
	var q struct {
		OracleWorld
		Others       []json.RawMessage
		Projects     []json.RawMessage
		SelfHeal     int
		Backoff      *struct{ Initial, Factor, Cap int }
		SyncTimeout  int
		Refresh      int
		HardRefresh  int
		InlineHealth bool
		Namespaces   []string
		Steps        []oracleLoopStep
	}
	if err := json.Unmarshal([]byte(absoluteTimes(string(input))), &q); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	manager, client := oracleSettings(ctx, q.Config, oracleClusterSecret())
	objects, err := oracleObjects(q.Live)
	if err != nil {
		return nil, err
	}
	cluster := simcluster.New(objects)
	kubectl := &oracleKubectl{Kubectl: cluster.Kubectl(), cluster: cluster}
	var app v1alpha1.Application
	if err := json.Unmarshal(q.App, &app); err != nil {
		return nil, err
	}
	stored := []runtime.Object{&app}
	for _, raw := range q.Others {
		var a v1alpha1.Application
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, err
		}
		stored = append(stored, &a)
	}
	var projects []*v1alpha1.AppProject
	for _, raw := range append([]json.RawMessage{q.Project}, q.Projects...) {
		var p v1alpha1.AppProject
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		projects = append(projects, &p)
		stored = append(stored, p.DeepCopy())
	}
	apps := appclientset.NewSimpleClientset(stored...)
	reactor := apps.ReactionChain[0]
	var failures []int
	failing := ""
	apps.PrependReactor("*", "applications", func(action kubetesting.Action) (bool, runtime.Object, error) {
		if action.GetVerb() == failing && len(failures) > 0 {
			code := failures[0]
			failures = failures[1:]
			if code != 200 {
				return true, nil, apierrors.NewGenericServerResponse(code, action.GetVerb(), schema.GroupResource{Resource: "applications"}, "", "failure "+strconv.Itoa(code), 0, false)
			}
		}
		handled, obj, err := reactor.React(action)
		var status apierrors.APIStatus
		if action.GetVerb() == "patch" && err != nil && !errors.As(err, &status) {
			err = apierrors.NewGenericServerResponse(http.StatusUnprocessableEntity, "patch", schema.GroupResource{}, "", err.Error(), 0, false)
		}
		return handled, obj, err
	})
	cache := appstatecache.NewCache(cacheutil.NewCache(cacheutil.NewInMemoryCache(time.Hour)), time.Hour)
	var backoff *wait.Backoff
	if q.Backoff != nil {
		backoff = &wait.Backoff{Duration: time.Duration(q.Backoff.Initial) * time.Second, Factor: float64(q.Backoff.Factor), Cap: time.Duration(q.Backoff.Cap) * time.Second}
	}
	ctrl, err := NewApplicationController(oracleNamespace, manager, client, apps, &oracleRepoClient{world: &q.OracleWorld}, nil, cache, &oracleHookKubectl{oracleKubectl: kubectl},
		time.Duration(q.Refresh)*time.Second, time.Duration(q.HardRefresh)*time.Second, 0, time.Duration(q.SelfHeal)*time.Second, backoff,
		time.Duration(q.SyncTimeout)*time.Second, 0, 0, 0, nil, nil, nil, 0, q.InlineHealth, nil, q.Namespaces, nil, false, false,
		normalizers.IgnoreNormalizerOpts{JQExecutionTimeout: time.Second}, argo.DefaultEnableEventList(), false)
	if err != nil {
		return nil, err
	}
	ctrl.clusterSharding = sharding.NewClusterSharding(ctrl.db, 0, 1, "legacy")
	resourceTracking := argo.NewResourceTracking()
	live := &oracleLoopLive{oracleSimLive: oracleSimLive{cluster: cluster, failure: &q.LiveError},
		instance: func(a *v1alpha1.Application) string { return a.InstanceName(oracleNamespace) },
		tracking: func(o *unstructured.Unstructured) string {
			label, _ := manager.GetAppInstanceLabelKey()
			method, _ := manager.GetTrackingMethod()
			id, _ := manager.GetInstallationID()
			return resourceTracking.GetAppName(o, label, v1alpha1.TrackingMethod(method), id)
		}}
	ctrl.stateCache = live
	ctrl.appStateManager.(*appStateManager).liveStateCache = live
	ctrl.projInformer = oracleSynced{ctrl.projInformer}
	var calls []string
	refreshes := &oracleQueue{name: "refresh", calls: &calls}
	comparisons := &oracleQueue{name: "compare", calls: &calls}
	operations := &oracleQueue{name: "operate", calls: &calls}
	projectQueue := &oracleQueue{name: "project", calls: &calls}
	ctrl.appRefreshQueue, ctrl.appComparisonTypeRefreshQueue, ctrl.appOperationQueue, ctrl.projectRefreshQueue = refreshes, comparisons, operations, projectQueue
	for _, p := range projects {
		_ = ctrl.projInformer.GetIndexer().Add(p)
	}
	for range 500 {
		if _, _, _, _, _, err := ctrl.appStateManager.(*appStateManager).getComparisonSettings(); err == nil {
			if _, err := ctrl.db.GetCluster(ctx, OracleServer); err == nil {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	store := ctrl.appInformer.GetIndexer()
	list := func() []v1alpha1.Application {
		r, err := apps.Tracker().List(v1alpha1.SchemeGroupVersion.WithResource("applications"), v1alpha1.SchemeGroupVersion.WithKind("Application"), "")
		if err != nil {
			panic(err)
		}
		return r.(*v1alpha1.ApplicationList).Items
	}
	handlers := ctrl.applicationEventHandlerFuncs()
	watch := func() {
		known := map[string]bool{}
		items := list()
		sort.Slice(items, func(i, j int) bool {
			return items[i].Namespace+"/"+items[i].Name < items[j].Namespace+"/"+items[j].Name
		})
		for i := range items {
			a := items[i].DeepCopy()
			key := a.Namespace + "/" + a.Name
			known[key] = true
			old, exists, _ := store.GetByKey(key)
			_ = store.Add(a)
			// The informer reports all applications again from time to time.
			if exists {
				handlers.OnUpdate(old, a)
			} else {
				handlers.OnAdd(a, false)
			}
		}
		for _, key := range store.ListKeys() {
			if !known[key] {
				old, _, _ := store.GetByKey(key)
				_ = store.Delete(old)
				handlers.OnDelete(old)
			}
		}
	}
	resource := v1alpha1.SchemeGroupVersion.WithResource("applications")
	// Time passes for everything that has been stored.
	age := func(seconds int) error {
		for _, a := range list() {
			data, _ := json.Marshal(a)
			var older v1alpha1.Application
			if err := json.Unmarshal([]byte(shiftTimes(string(data), seconds)), &older); err != nil {
				return err
			}
			_ = apps.Tracker().Update(resource, &older, older.Namespace)
		}
		for _, k := range store.ListKeys() {
			old, _, _ := store.GetByKey(k)
			data, _ := json.Marshal(old)
			var copy v1alpha1.Application
			if err := json.Unmarshal([]byte(shiftTimes(string(data), seconds)), &copy); err != nil {
				return err
			}
			_ = store.Update(&copy)
		}
		return nil
	}
	watch()
	calls = nil

	main := app.Namespace + "/" + app.Name
	results := []any{}
	started := time.Now()
	shift := 0
	for index, step := range q.Steps {
		// Each step seems to take 14 seconds, however fast this computer is. That is never close to the end of a delay.
		nextShift := 14*(index+1) - int(time.Since(started).Seconds()+0.5)
		if err := age(nextShift - shift); err != nil {
			return nil, err
		}
		shift = nextShift
		calls = nil
		cluster.Log = nil
		kubectl.users = nil
		client.ClearActions()
		if step.Repos != nil {
			q.Repos = step.Repos
		}
		key := step.Key
		if key == "" {
			key = main
		}
		namespace, name, _ := strings.Cut(key, "/")
		current := func() *v1alpha1.Application {
			for _, a := range list() {
				if a.Namespace == namespace && a.Name == name {
					return a.DeepCopy()
				}
			}
			return nil
		}
		switch step.Do {
		case "refresh":
			if step.Level != nil {
				ctrl.requestAppRefresh(key, CompareWith(*step.Level).Pointer(), nil)
			}
			refreshes.next = key
			ctrl.processAppRefreshQueueItem()
		case "operate":
			operations.next = key
			ctrl.processAppOperationQueueItem()
		case "project":
			projectQueue.next = key
			ctrl.processProjectQueueItem(ctx)
		case "advance":
			cluster.Advance()
		case "lose":
			cluster.Lose(step.Seconds)
		case "age":
			if err := age(step.Seconds); err != nil {
				return nil, err
			}
		case "patch", "terminate":
			a := current()
			if a == nil || step.Do == "terminate" && !isOperationInProgress(a) {
				break
			}
			patchFailures := failures
			failures = nil
			if _, err := apps.ArgoprojV1alpha1().Applications(namespace).Patch(ctx, name, types.MergePatchType, step.Patch, metav1.PatchOptions{}); err != nil {
				return nil, err
			}
			failures = patchFailures
			if !step.Quiet {
				watch()
			}
		case "delete":
			a := current()
			if a == nil || a.DeletionTimestamp != nil {
				break
			}
			if len(a.Finalizers) > 0 {
				now := metav1.Now()
				a.DeletionTimestamp = &now
				_ = apps.Tracker().Update(resource, a, namespace)
			} else {
				_ = apps.Tracker().Delete(resource, namespace, name)
			}
			if !step.Quiet {
				watch()
			}
		case "watch":
			watch()
		case "deleteProject":
			p, err := apps.ArgoprojV1alpha1().AppProjects(oracleNamespace).Get(ctx, name, metav1.GetOptions{})
			if err != nil {
				break
			}
			now := metav1.Now()
			p.DeletionTimestamp = &now
			_, _ = apps.ArgoprojV1alpha1().AppProjects(oracleNamespace).Update(ctx, p, metav1.UpdateOptions{})
			_ = ctrl.projInformer.GetIndexer().Update(p.DeepCopy())
			ctrl.InvalidateProjectsCache()
			_ = store.Replace(store.List(), "")
		case "patchProject":
			p, err := apps.ArgoprojV1alpha1().AppProjects(oracleNamespace).Patch(ctx, name, types.MergePatchType, step.Patch, metav1.PatchOptions{})
			if err != nil {
				break
			}
			_ = ctrl.projInformer.GetIndexer().Update(p.DeepCopy())
			ctrl.InvalidateProjectsCache()
			// The index of applications that watch for orphans only follows changes of the applications.
			_ = store.Replace(store.List(), "")
		case "repos":
		case "live":
			q.LiveError = step.Error
		case "fail":
			failing, failures = step.Verb, append([]int{}, step.Codes...)
		case "object":
			ctrl.handleObjectUpdated(step.Managed, step.Ref)
		default:
			return nil, fmt.Errorf("unknown step %q", step.Do)
		}
		if step.Do != "fail" {
			failures = nil
		}
		state := map[string]any{}
		for _, a := range list() {
			state[a.Namespace+"/"+a.Name] = a
		}
		known := map[string]any{}
		for _, k := range store.ListKeys() {
			a, _, _ := store.GetByKey(k)
			known[k] = a
		}
		var projectState []any
		if ps, err := apps.ArgoprojV1alpha1().AppProjects(oracleNamespace).List(ctx, metav1.ListOptions{}); err == nil {
			for _, p := range ps.Items {
				projectState = append(projectState, map[string]any{"name": p.Name, "finalizers": p.Finalizers})
			}
		}
		instance := app.InstanceName(oracleNamespace)
		var tree *v1alpha1.ApplicationTree
		if t := (v1alpha1.ApplicationTree{}); cache.GetAppResourcesTree(instance, &t) == nil {
			tree = &t
			sort.Slice(tree.Nodes, func(i, j int) bool {
				return tree.Nodes[i].FullName()+tree.Nodes[i].Namespace < tree.Nodes[j].FullName()+tree.Nodes[j].Namespace
			})
		}
		var managed []*v1alpha1.ResourceDiff
		_ = cache.GetAppManagedResources(instance, &managed)
		var events []any
		for _, a := range client.Actions() {
			if c, ok := a.(kubetesting.CreateAction); ok && c.GetResource().Resource == "events" {
				e := c.GetObject().(*corev1.Event)
				events = append(events, map[string]any{"type": e.Type, "reason": e.Reason, "message": e.Message, "name": e.InvolvedObject.Name, "labels": e.Labels})
			}
		}
		sort.Strings(cluster.Log)
		sort.Strings(calls)
		liveKeys := []string{}
		for key := range cluster.Live() {
			liveKeys = append(liveKeys, key.String())
		}
		sort.Strings(liveKeys)
		requested := map[string]any{}
		for k, v := range ctrl.refreshRequestedApps {
			requested[k] = v
		}
		data, err := json.Marshal(map[string]any{"apps": state, "store": known, "projects": projectState, "tree": tree, "managed": managed, "events": events,
			"log": cluster.Log, "users": kubectl.users, "live": liveKeys, "calls": calls, "requested": requested})
		if err != nil {
			return nil, err
		}
		results = append(results, json.RawMessage(relativeTimes(string(data))))
	}
	return results, nil
}

// Deletion hooks go straight to kubectl; syncs get the fake context.
type oracleHookKubectl struct {
	*oracleKubectl
	mu sync.Mutex
}

func (k *oracleHookKubectl) SetOnKubectlRun(kube.OnKubectlRunFunc) {}

func (k *oracleHookKubectl) user(config *rest.Config) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.users = append(k.users, config.Impersonate.UserName)
}
func (k *oracleHookKubectl) CreateResource(ctx context.Context, config *rest.Config, gvk schema.GroupVersionKind, name, namespace string, obj *unstructured.Unstructured, o metav1.CreateOptions, s ...string) (*unstructured.Unstructured, error) {
	k.user(config)
	return k.oracleKubectl.CreateResource(ctx, config, gvk, name, namespace, obj, o, s...)
}
func (k *oracleHookKubectl) DeleteResource(ctx context.Context, config *rest.Config, gvk schema.GroupVersionKind, name, namespace string, o metav1.DeleteOptions) error {
	k.user(config)
	return k.oracleKubectl.DeleteResource(ctx, config, gvk, name, namespace, o)
}
