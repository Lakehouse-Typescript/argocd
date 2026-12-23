// Runs the original sync engine against a simulated cluster. See test/sync/simulated-cluster.ts for the rules.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	cmdutil "k8s.io/kubectl/pkg/cmd/util"

	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/health"
	gosync "github.com/argoproj/argo-cd/gitops-engine/v3/pkg/sync"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/sync/common"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
)

const prefix = "test.example.com/"

var _ = corev1.NamespaceDefault

type scenario struct {
	Targets  []map[string]any `json:"targets"`
	Live     []map[string]any `json:"live"`
	Steps    int              `json:"steps"`
	Change   *struct {
		Step    int              `json:"step"`
		Targets []map[string]any `json:"targets"`
	} `json:"change"`
	Terminate int      `json:"terminate"`
	Options   options  `json:"options"`
}
type options struct {
	DryRun, Prune, PruneLast, PruneConfirmed, Force, Replace, NoValidate, ServerSideApply, SkipHooks, SkipDryRunOnMissingResource, NoMigration, CreateNamespace bool
	DefaultPruneOption, PropagationPolicy, OnlyName, Unmodified, WaveError, Forbidden string
}

type cluster struct {
	mu    sync.Mutex
	objs  map[string]*unstructured.Unstructured
	log   []string
	known map[string]bool
}

func keyOf(o *unstructured.Unstructured) string {
	k := kube.GetResourceKey(o)
	if !namespaced(k.Kind) { k.Namespace = "" }
	return k.String()
}
func namespaced(kind string) bool { return kind != "Namespace" && kind != "ClusterRole" && kind != "CustomResourceDefinition" }
func rule(o *unstructured.Unstructured, name string) string { return o.GetAnnotations()[prefix+name] }

func statusErr(code int32, reason metav1.StatusReason, msg string) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{Status: "Failure", Code: code, Reason: reason, Message: msg}}
}
func notFound(key string) error { return statusErr(404, metav1.StatusReasonNotFound, key+" not found") }

func (c *cluster) record(format string, a ...any) { c.log = append(c.log, fmt.Sprintf(format, a...)) }

func (c *cluster) key(gvk schema.GroupVersionKind, name, ns string) string {
	if !namespaced(gvk.Kind) { ns = "" }
	k := kube.NewResourceKey(gvk.Group, gvk.Kind, ns, name)
	return k.String()
}

func (c *cluster) get(gvk schema.GroupVersionKind, name, ns string) (*unstructured.Unstructured, error) {
	c.mu.Lock(); defer c.mu.Unlock()
	key := c.key(gvk, name, ns)
	if strings.HasPrefix(name, "hidden") { return nil, statusErr(403, metav1.StatusReasonForbidden, "no access to "+key) }
	o := c.objs[key]
	if o == nil { return nil, notFound(key) }
	return o.DeepCopy(), nil
}

func (c *cluster) update(o *unstructured.Unstructured) error {
	c.mu.Lock(); defer c.mu.Unlock()
	key := keyOf(o)
	c.record("update %s rv=%s finalizers=%s", key, o.GetResourceVersion(), strings.Join(o.GetFinalizers(), ","))
	cur := c.objs[key]
	if cur == nil { return notFound(key) }
	if rule(cur, "update") == "fail" { return statusErr(500, metav1.StatusReasonInternalError, "update of "+key+" failed") }
	if cur.GetResourceVersion() != o.GetResourceVersion() { return statusErr(409, metav1.StatusReasonConflict, key+" was modified") }
	n := o.DeepCopy()
	n.SetResourceVersion(bump(cur.GetResourceVersion()))
	if n.GetDeletionTimestamp() != nil && len(n.GetFinalizers()) == 0 { delete(c.objs, key); return nil }
	c.objs[key] = n
	return nil
}

func bump(rv string) string { n, _ := strconv.Atoi(rv); return strconv.Itoa(n + 1) }

func (c *cluster) remove(gvk schema.GroupVersionKind, name, ns string, opts metav1.DeleteOptions) error {
	c.mu.Lock(); defer c.mu.Unlock()
	key := c.key(gvk, name, ns)
	c.record("delete %s %s", key, *opts.PropagationPolicy)
	o := c.objs[key]
	if o == nil { return notFound(key) }
	if rule(o, "delete") == "fail" { return statusErr(500, metav1.StatusReasonInternalError, "deletion of "+key+" failed") }
	if len(o.GetFinalizers()) == 0 { delete(c.objs, key); return nil }
	n := o.DeepCopy()
	t := metav1.NewTime(time.Unix(1700000000, 0))
	n.SetDeletionTimestamp(&t)
	n.SetResourceVersion(bump(n.GetResourceVersion()))
	c.objs[key] = n
	return nil
}

func (c *cluster) write(verb string, o *unstructured.Unstructured, dry cmdutil.DryRunStrategy, flags string) (string, error) {
	c.mu.Lock(); defer c.mu.Unlock()
	key := keyOf(o)
	c.record("%s %s dry=%v %s", verb, key, dry == cmdutil.DryRunClient, flags)
	r := rule(o, "apply")
	if r == "invalid" || r == "fail" && dry == cmdutil.DryRunNone { return "", errors.New(verb + " of " + key + " failed") }
	if dry != cmdutil.DryRunNone { return key + " dry run", nil }
	if gk := o.GroupVersionKind(); gk.Group == "test.io" && !c.known[gk.Group+"/"+gk.Kind] { return "", errors.New("no matches for kind " + gk.Kind) }
	n := o.DeepCopy()
	if !namespaced(o.GetKind()) { unstructured.RemoveNestedField(n.Object, "metadata", "namespace") }
	state := " created"
	if cur := c.objs[key]; cur != nil {
		state = " configured"
		n.SetResourceVersion(bump(cur.GetResourceVersion()))
		n.SetUID(cur.GetUID())
		if f := cur.GetFinalizers(); len(f) > 0 { n.SetFinalizers(f) }
		if d := cur.GetDeletionTimestamp(); d != nil { n.SetDeletionTimestamp(d) }
	} else {
		n.SetResourceVersion("1")
		n.SetUID(types.UID(key))
	}
	c.objs[key] = n
	if kube.IsCRD(o) {
		g, _, _ := unstructured.NestedString(o.Object, "spec", "group")
		k, _, _ := unstructured.NestedString(o.Object, "spec", "names", "kind")
		c.known[g+"/"+k] = true
	}
	return key + state, nil
}

// advance lets time pass: ages objects, which changes their health, and ends slow deletions.
func (c *cluster) advance() {
	for key, o := range c.objs {
		n := o.DeepCopy()
		a := n.GetAnnotations()
		if a == nil { a = map[string]string{} }
		age, _ := strconv.Atoi(a[prefix+"age"])
		a[prefix+"age"] = strconv.Itoa(age + 1)
		n.SetAnnotations(a)
		if rule(n, "vanish") == strconv.Itoa(age+1) { delete(c.objs, key); continue }
		if n.GetDeletionTimestamp() != nil {
			f := slices.DeleteFunc(n.GetFinalizers(), func(s string) bool { return s == "example.com/hold" })
			n.SetFinalizers(f)
			if len(f) == 0 { delete(c.objs, key); continue }
		}
		if rule(n, "touch") == "true" { n.SetResourceVersion(bump(n.GetResourceVersion())) }
		c.objs[key] = n
	}
}

func (c *cluster) GetResourceHealth(o *unstructured.Unstructured) (*health.HealthStatus, error) {
	h := rule(o, "health")
	if h == "" { return nil, nil }
	list := strings.Split(h, ",")
	age, _ := strconv.Atoi(rule(o, "age"))
	h = list[min(age, len(list)-1)]
	if h == "error" { return nil, errors.New("check failed") }
	return &health.HealthStatus{Status: health.HealthStatusCode(h), Message: o.GetName() + " is " + h}, nil
}

type disco struct{ discovery.DiscoveryInterface; c *cluster }

func (d disco) ServerResourcesForGroupVersion(gv string) (*metav1.APIResourceList, error) {
	d.c.mu.Lock(); defer d.c.mu.Unlock()
	verbs := metav1.Verbs{"get", "update", "delete", "patch", "create"}
	p, _ := schema.ParseGroupVersion(gv)
	var l []metav1.APIResource
	for _, k := range []string{"Namespace", "ConfigMap", "Service", "Deployment", "Job", "Pod", "ClusterRole", "CustomResourceDefinition"} {
		if p.Group != "test.io" { l = append(l, metav1.APIResource{Kind: k, Name: strings.ToLower(k), Namespaced: namespaced(k), Verbs: verbs}) }
	}
	for k := range d.c.known {
		if g, kind, _ := strings.Cut(k, "/"); g == p.Group { l = append(l, metav1.APIResource{Kind: kind, Name: strings.ToLower(kind), Namespaced: true, Verbs: verbs}) }
	}
	if l == nil { return nil, notFound("group " + gv) }
	return &metav1.APIResourceList{GroupVersion: gv, APIResources: l}, nil
}

type dyn struct{ dynamic.Interface; c *cluster }
type res struct{ dynamic.NamespaceableResourceInterface; c *cluster; gvr schema.GroupVersionResource; ns string }

func (d dyn) Resource(r schema.GroupVersionResource) dynamic.NamespaceableResourceInterface { return res{c: d.c, gvr: r} }
func (r res) Namespace(ns string) dynamic.ResourceInterface { r.ns = ns; return r }
func (r res) gvk() schema.GroupVersionKind {
	for _, k := range []string{"Namespace", "ConfigMap", "Service", "Deployment", "Job", "Pod", "ClusterRole", "CustomResourceDefinition", "Thing"} {
		if strings.ToLower(k) == r.gvr.Resource { return r.gvr.GroupVersion().WithKind(k) }
	}
	panic(r.gvr.Resource)
}
func (r res) Get(_ context.Context, name string, _ metav1.GetOptions, _ ...string) (*unstructured.Unstructured, error) { return r.c.get(r.gvk(), name, r.ns) }
func (r res) Update(_ context.Context, o *unstructured.Unstructured, _ metav1.UpdateOptions, _ ...string) (*unstructured.Unstructured, error) { return o, r.c.update(o) }
func (r res) Delete(_ context.Context, name string, o metav1.DeleteOptions, _ ...string) error { return r.c.remove(r.gvk(), name, r.ns, o) }
func (r res) Patch(_ context.Context, name string, _ types.PatchType, _ []byte, _ metav1.PatchOptions, _ ...string) (*unstructured.Unstructured, error) {
	r.c.mu.Lock(); defer r.c.mu.Unlock()
	key := r.c.key(r.gvk(), name, r.ns)
	r.c.record("migrate %s", key)
	if o := r.c.objs[key]; o != nil && rule(o, "migrate") == "fail" { return nil, statusErr(500, metav1.StatusReasonInternalError, "migration of "+key+" failed") }
	return nil, nil
}

type kubectl struct{ kube.Kubectl; c *cluster }

func (k kubectl) GetResource(_ context.Context, _ *rest.Config, gvk schema.GroupVersionKind, name, ns string) (*unstructured.Unstructured, error) { return k.c.get(gvk, name, ns) }
func (k kubectl) DeleteResource(_ context.Context, _ *rest.Config, gvk schema.GroupVersionKind, name, ns string, o metav1.DeleteOptions) error { return k.c.remove(gvk, name, ns, o) }

type ops struct{ kube.ResourceOperations; c *cluster }

func (o ops) ApplyResource(_ context.Context, obj *unstructured.Unstructured, dry cmdutil.DryRunStrategy, force, validate, ssa bool, manager string) (string, error) {
	return o.c.write("apply", obj, dry, fmt.Sprintf("force=%v validate=%v ssa=%v", force, validate, ssa))
}
func (o ops) CreateResource(_ context.Context, obj *unstructured.Unstructured, dry cmdutil.DryRunStrategy, validate bool) (string, error) {
	return o.c.write("create", obj, dry, fmt.Sprintf("validate=%v", validate))
}
func (o ops) ReplaceResource(_ context.Context, obj *unstructured.Unstructured, dry cmdutil.DryRunStrategy, force bool) (string, error) {
	return o.c.write("replace", obj, dry, fmt.Sprintf("force=%v", force))
}
func (o ops) UpdateResource(_ context.Context, obj *unstructured.Unstructured, dry cmdutil.DryRunStrategy) (*unstructured.Unstructured, error) {
	_, err := o.c.write("put", obj, dry, "rv="+obj.GetResourceVersion())
	return obj, err
}

type info struct{ c *cluster }

func (i info) IsNamespaced(gk schema.GroupKind) (bool, error) {
	if gk.Group == "test.io" && !i.c.known[gk.String()] && !i.c.known[gk.Group+"/"+gk.Kind] { return false, errors.New("unknown") }
	return namespaced(gk.Kind), nil
}

type step struct {
	Phase   string   `json:"phase"`
	Message string   `json:"message"`
	Results []any    `json:"results"`
	Log     []string `json:"log"`
	Waves   []string `json:"waves"`
}

func objects(l []map[string]any) (r []*unstructured.Unstructured) {
	for _, m := range l { r = append(r, (&unstructured.Unstructured{Object: m}).DeepCopy()) }
	return r
}

func run(s scenario) []step {
	c := &cluster{objs: map[string]*unstructured.Unstructured{}, known: map[string]bool{}}
	for _, o := range objects(s.Live) { c.objs[keyOf(o)] = o; if kube.IsCRD(o) { c.known["test.io/Thing"] = true } }
	o := s.Options
	started := time.Unix(1700000000, 0)
	var phase common.OperationPhase
	var message string
	var results []common.ResourceSyncResult
	var out []step
	for i := 0; i < s.Steps; i++ {
		if s.Change != nil && i >= s.Change.Step { s.Targets = s.Change.Targets }
		live := map[kube.ResourceKey]*unstructured.Unstructured{}
		for _, v := range c.objs { live[kube.GetResourceKey(v)] = v.DeepCopy() }
		rec := gosync.Reconcile(objects(s.Targets), live, "app", info{c})
		st := step{Waves: []string{}}
		c.log = []string{}
		opts := []gosync.SyncOpt{
			gosync.WithOperationSettings(o.DryRun, o.Prune, o.Force, o.SkipHooks), gosync.WithPruneLast(o.PruneLast), gosync.WithPruneConfirmed(o.PruneConfirmed),
			gosync.WithReplace(o.Replace), gosync.WithManifestValidation(!o.NoValidate), gosync.WithServerSideApply(o.ServerSideApply), gosync.WithServerSideApplyManager("argocd-controller"),
			gosync.WithSkipDryRunOnMissingResource(o.SkipDryRunOnMissingResource), gosync.WithClientSideApplyMigration(!o.NoMigration, "kubectl-client-side-apply"),
			gosync.WithHealthOverride(c), gosync.WithInitialState(phase, message, results, metav1.NewTime(started)),
			gosync.WithSyncWaveHook(func(p common.SyncPhase, wave int, final bool) error {
				st.Waves = append(st.Waves, fmt.Sprintf("%s/%d %v", p, wave, final))
				if o.WaveError == fmt.Sprintf("%s/%d", p, wave) { return errors.New("wave failed") }
				return nil
			}),
			gosync.WithPermissionValidator(func(u *unstructured.Unstructured, r *metav1.APIResource) error {
				if o.Forbidden != "" && u.GetName() == o.Forbidden { return fmt.Errorf("%s is not permitted (namespaced: %v)", u.GetName(), r.Namespaced) }
				return nil
			}),
		}
		if o.DefaultPruneOption != "" { opts = append(opts, gosync.WithDefaultPruneOption(&o.DefaultPruneOption)) }
		if o.PropagationPolicy != "" { p := metav1.DeletionPropagation(o.PropagationPolicy); opts = append(opts, gosync.WithPrunePropagationPolicy(&p)) }
		if o.OnlyName != "" { opts = append(opts, gosync.WithResourcesFilter(func(k kube.ResourceKey, _, _ *unstructured.Unstructured) bool { return k.Name == o.OnlyName })) }
		if o.CreateNamespace {
			opts = append(opts, gosync.WithNamespaceModifier(func(managed, live *unstructured.Unstructured) (bool, error) { return live == nil, nil }))
		}
		var modified map[kube.ResourceKey]bool
		if o.Unmodified != "" {
			modified = map[kube.ResourceKey]bool{}
			for j := range rec.Target { if t := rec.Live[j]; t != nil { modified[kube.GetResourceKey(t)] = t.GetName() != o.Unmodified } }
		}
		ctx := gosync.NewOracleContext("abcdef1234567", rec, dyn{c: c}, disco{c: c}, kubectl{c: c}, ops{c: c}, "app", modified, opts...)
		if s.Terminate > 0 && i == s.Terminate { ctx.Terminate(context.Background()) } else { ctx.Sync(context.Background()) }
		phase, message, results = ctx.GetState()
		st.Phase, st.Message = string(phase), message
		st.Results = []any{}
		for _, r := range results {
			st.Results = append(st.Results, map[string]any{"key": r.ResourceKey.String(), "status": r.Status, "message": r.Message, "hookType": r.HookType, "hookPhase": r.HookPhase, "syncPhase": r.SyncPhase, "version": r.Version, "order": r.Order})
		}
		sort.Strings(c.log)
		st.Log = c.log
		out = append(out, st)
		if phase.Completed() { break }
		c.advance()
	}
	return out
}

func main() {
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	w := bufio.NewWriter(os.Stdout)
	defer w.Flush()
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 0 {
			var c struct { P scenario `json:"p"` }
			if e := json.Unmarshal(line, &c); e != nil { panic(e) }
			b, _ := json.Marshal(map[string]any{"result": run(c.P)})
			w.Write(b); w.WriteByte('\n')
		}
		if err != nil { return }
	}
}
