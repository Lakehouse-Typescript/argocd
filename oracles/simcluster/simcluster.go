// Package simcluster simulates a cluster. See test/sync/simulated-cluster.ts for the rules.
package simcluster

import (
	"sort"
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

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
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
)


const prefix = "test.example.com/"

type Cluster struct {
	mu    sync.Mutex
	objs  map[string]*unstructured.Unstructured
	Log   []string
	known map[string]bool
}

// New creates a cluster with some objects.
func New(live []*unstructured.Unstructured) *Cluster {
	c := &Cluster{objs: map[string]*unstructured.Unstructured{}, known: map[string]bool{}}
	for _, o := range live {
		c.objs[keyOf(o)] = o
		if kube.IsCRD(o) { c.known["test.io/Thing"] = true }
	}
	return c
}

// Live returns copies of all objects by their own key.
func (c *Cluster) Live() map[kube.ResourceKey]*unstructured.Unstructured {
	live := map[kube.ResourceKey]*unstructured.Unstructured{}
	for _, v := range c.objs { live[kube.GetResourceKey(v)] = v.DeepCopy() }
	return live
}

func (c *Cluster) Dynamic() dynamic.Interface { return dyn{c: c} }
func (c *Cluster) Discovery() discovery.DiscoveryInterface { return disco{c: c} }
func (c *Cluster) Kubectl() kube.Kubectl { return kubectl{c: c} }
func (c *Cluster) Operations() kube.ResourceOperations { return ops{c: c} }

// Resources lists what the API server offers.
func (c *Cluster) Resources() (r []kube.APIResourceInfo) {
	for _, gv := range []string{"apps/v1", "batch/v1", "rbac.authorization.k8s.io/v1", "v1"} {
		for _, k := range map[string][]string{"apps/v1": {"Deployment"}, "batch/v1": {"Job"}, "rbac.authorization.k8s.io/v1": {"ClusterRole"}, "v1": {"ConfigMap", "Namespace", "Pod", "Service"}}[gv] {
			p, _ := schema.ParseGroupVersion(gv)
			r = append(r, kube.APIResourceInfo{GroupKind: schema.GroupKind{Group: p.Group, Kind: k}, GroupVersionResource: p.WithResource(strings.ToLower(k))})
		}
	}
	return r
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

func (c *Cluster) record(format string, a ...any) { c.Log = append(c.Log, fmt.Sprintf(format, a...)) }

func (c *Cluster) key(gvk schema.GroupVersionKind, name, ns string) string {
	if !namespaced(gvk.Kind) { ns = "" }
	k := kube.NewResourceKey(gvk.Group, gvk.Kind, ns, name)
	return k.String()
}

func (c *Cluster) get(gvk schema.GroupVersionKind, name, ns string) (*unstructured.Unstructured, error) {
	c.mu.Lock(); defer c.mu.Unlock()
	key := c.key(gvk, name, ns)
	if strings.HasPrefix(name, "hidden") { return nil, statusErr(403, metav1.StatusReasonForbidden, "no access to "+key) }
	o := c.objs[key]
	if o == nil { return nil, notFound(key) }
	return o.DeepCopy(), nil
}

func (c *Cluster) update(o *unstructured.Unstructured) error {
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

// Lose deletes one of the objects behind the controller's back.
func (c *Cluster) Lose(index int) {
	c.mu.Lock(); defer c.mu.Unlock()
	keys := []string{}
	for k := range c.objs { keys = append(keys, k) }
	sort.Strings(keys)
	if len(keys) > 0 { delete(c.objs, keys[index%len(keys)]) }
}

func bump(rv string) string { n, _ := strconv.Atoi(rv); return strconv.Itoa(n + 1) }

func (c *Cluster) remove(gvk schema.GroupVersionKind, name, ns string, opts metav1.DeleteOptions) error {
	c.mu.Lock(); defer c.mu.Unlock()
	key := c.key(gvk, name, ns)
	policy := metav1.DeletePropagationForeground
	if opts.PropagationPolicy != nil { policy = *opts.PropagationPolicy }
	c.record("delete %s %s", key, policy)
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

func (c *Cluster) write(verb string, o *unstructured.Unstructured, dry cmdutil.DryRunStrategy, flags string) (string, error) {
	c.mu.Lock(); defer c.mu.Unlock()
	key := keyOf(o)
	c.record("%s %s dry=%v %s", verb, key, dry == cmdutil.DryRunClient, flags)
	r := rule(o, "apply")
	if dry == cmdutil.DryRunNone {
		if text := map[string]string{"gone": "the server could not find the requested resource", "long": "metadata.annotations: Too long: must have at most 262144 bytes"}[r]; text != "" { return "", errors.New(text) }
	}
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

// Advance lets time pass: ages objects, which changes their health, and ends slow deletions.
func (c *Cluster) Advance() {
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

func (c *Cluster) GetResourceHealth(o *unstructured.Unstructured) (*health.HealthStatus, error) {
	h := rule(o, "health")
	if h == "" { return nil, nil }
	list := strings.Split(h, ",")
	age, _ := strconv.Atoi(rule(o, "age"))
	h = list[min(age, len(list)-1)]
	if h == "error" { return nil, errors.New("check failed") }
	return &health.HealthStatus{Status: health.HealthStatusCode(h), Message: o.GetName() + " is " + h}, nil
}

type disco struct{ discovery.DiscoveryInterface; c *Cluster }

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

type dyn struct{ dynamic.Interface; c *Cluster }
type res struct{ dynamic.NamespaceableResourceInterface; c *Cluster; gvr schema.GroupVersionResource; ns string }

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

type kubectl struct{ kube.Kubectl; c *Cluster }

func (k kubectl) GetResource(_ context.Context, _ *rest.Config, gvk schema.GroupVersionKind, name, ns string) (*unstructured.Unstructured, error) { return k.c.get(gvk, name, ns) }
func (k kubectl) DeleteResource(_ context.Context, _ *rest.Config, gvk schema.GroupVersionKind, name, ns string, o metav1.DeleteOptions) error { return k.c.remove(gvk, name, ns, o) }

func (k kubectl) CreateResource(_ context.Context, _ *rest.Config, gvk schema.GroupVersionKind, name, ns string, o *unstructured.Unstructured, _ metav1.CreateOptions, _ ...string) (*unstructured.Unstructured, error) {
	k.c.mu.Lock(); defer k.c.mu.Unlock()
	key := k.c.key(gvk, name, ns)
	k.c.record("post %s", key)
	if rule(o, "apply") == "fail" { return nil, statusErr(500, metav1.StatusReasonInternalError, "creation of "+key+" failed") }
	if k.c.objs[key] != nil { return nil, statusErr(409, metav1.StatusReasonAlreadyExists, key+" already exists") }
	n := o.DeepCopy()
	if !namespaced(o.GetKind()) { unstructured.RemoveNestedField(n.Object, "metadata", "namespace") }
	n.SetResourceVersion("1")
	n.SetUID(types.UID(key))
	k.c.objs[key] = n
	return n.DeepCopy(), nil
}

type ops struct{ kube.ResourceOperations; c *Cluster }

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



func (c *Cluster) IsNamespaced(gk schema.GroupKind) (bool, error) {
	if gk.Group == "test.io" && !c.known[gk.String()] && !c.known[gk.Group+"/"+gk.Kind] { return false, errors.New("unknown") }
	return namespaced(gk.Kind), nil
}

