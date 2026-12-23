package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	dynfake "k8s.io/client-go/dynamic/fake"
	kubefake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/cache"
	"k8s.io/client-go/tools/record"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	log "github.com/sirupsen/logrus"
	"google.golang.org/grpc"

	"github.com/argoproj/argo-cd/v3/applicationset/controllers"
	"github.com/argoproj/argo-cd/v3/applicationset/controllers/template"
	"github.com/argoproj/argo-cd/v3/applicationset/generators"
	"github.com/argoproj/argo-cd/v3/applicationset/metrics"
	"github.com/argoproj/argo-cd/v3/applicationset/progressivesync"
	"github.com/argoproj/argo-cd/v3/applicationset/services"
	"github.com/argoproj/argo-cd/v3/applicationset/utils"
	"github.com/argoproj/argo-cd/v3/applicationset/webhook"
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	appclientset "github.com/argoproj/argo-cd/v3/pkg/client/clientset/versioned"
	typed "github.com/argoproj/argo-cd/v3/pkg/client/clientset/versioned/typed/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/reposerver/apiclient"
	"github.com/argoproj/argo-cd/v3/reposerver/apiclient/mocks"
	"github.com/argoproj/argo-cd/v3/util/db"
	"github.com/argoproj/argo-cd/v3/util/github_app"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

const argoNamespace = "argocd"

type route struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

type repoAnswer struct {
	Files       map[string]map[string]string `json:"files"`
	Directories []string                     `json:"directories"`
	Error       string                       `json:"error"`
}

type options struct {
	Policy               string   `json:"policy"`
	EnablePolicyOverride bool     `json:"enablePolicyOverride"`
	ProgressiveSyncs     bool     `json:"progressiveSyncs"`
	RefreshGraceSeconds  int      `json:"refreshGraceSeconds"`
	Namespaces           []string `json:"namespaces"`
	PreservedAnnotations []string `json:"preservedAnnotations"`
	PreservedLabels      []string `json:"preservedLabels"`
	MaxResourcesStatus   int      `json:"maxResourcesStatus"`
	DryRun               bool     `json:"dryRun"`
	AllowedScmProviders  []string `json:"allowedScmProviders"`
	DisableScmProviders  bool     `json:"disableScmProviders"`
	TokenRefStrict       bool     `json:"tokenRefStrict"`
	Submodules           bool     `json:"submodules"`
	NewGitFileGlobbing   bool     `json:"newGitFileGlobbing"`
}

type step struct {
	Op      string            `json:"op"`
	Name    string            `json:"name"`
	Kind    string            `json:"kind"`
	Seconds int               `json:"seconds"`
	Object  json.RawMessage   `json:"object"`
	Method  string            `json:"method"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

type worldInput struct {
	Objects   []json.RawMessage     `json:"objects"`
	ListKinds map[string]string     `json:"listKinds"`
	Repos     map[string]repoAnswer `json:"repos"`
	Routes    []route               `json:"routes"`
	Env       map[string]string     `json:"env"`
	Options   options               `json:"options"`
	Steps     []step                `json:"steps"`
}

type world struct {
	input        worldInput
	client       client.Client
	scheme       *runtime.Scheme
	core         map[string]runtime.Object
	others       []runtime.Object
	requests     []string
	repoRequests []string
	mu           sync.Mutex
	server       *httptest.Server

	stop       context.CancelFunc
	reconciler *controllers.ApplicationSetReconciler
	recorder   *record.FakeRecorder
	settings   *settings.SettingsManager
}

var times = regexp.MustCompile(`@now([+-]\d+)?`)

func (w *world) subst(text string) string {
	text = times.ReplaceAllStringFunc(text, func(found string) string {
		seconds, _ := strconv.Atoi(strings.TrimPrefix(found, "@now"))
		return time.Now().UTC().Add(time.Duration(seconds) * time.Second).Format(time.RFC3339)
	})
	if w.server == nil {
		return text
	}
	return strings.ReplaceAll(text, "{{server}}", w.server.URL)
}

func (w *world) unsubst(text string) string {
	if w.server == nil {
		return text
	}
	text = strings.ReplaceAll(text, w.server.URL, "{{server}}")
	return strings.ReplaceAll(text, strings.TrimPrefix(w.server.URL, "http://"), "{{host}}")
}

// Whoever runs the oracle may have credentials in the environment, which must not get into its answers.
func clearEnvironment() {
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(name, "AWS_") || strings.HasSuffix(name, "_TOKEN") || name == "BITBUCKET_API_BASE_URL" {
			_ = os.Unsetenv(name)
		}
	}
}

func (w *world) serve(rw http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	line := r.Method + " " + r.URL.RequestURI()
	for _, name := range []string{"Authorization", "Private-Token", "X-Atlassian-Token", "X-Amz-Target"} {
		value := r.Header.Get(name)
		if value != "" && !strings.HasPrefix(value, "AWS4-HMAC") && !strings.HasPrefix(value, "Bearer ey") {
			line += " " + name + "=" + value
		}
	}
	if len(body) > 0 {
		line += " " + string(body)
	}
	w.mu.Lock()
	w.requests = append(w.requests, w.unsubst(line))
	w.mu.Unlock()
	var found *route
	for i, candidate := range w.input.Routes {
		method := candidate.Method
		if method == "" {
			method = "GET"
		}
		if strings.HasPrefix(method, "AWS:") {
			if strings.HasSuffix(r.Header.Get("X-Amz-Target"), "."+method[4:]) {
				found = &w.input.Routes[i]
				break
			}
			continue
		}
		if method != r.Method {
			continue
		}
		if candidate.Path == r.URL.RequestURI() {
			found = &w.input.Routes[i]
			break
		}
		if found == nil && candidate.Path == r.URL.EscapedPath() {
			found = &w.input.Routes[i]
		}
	}
	if found == nil {
		rw.WriteHeader(404)
		_, _ = rw.Write([]byte(`{"message":"no such route"}`))
		return
	}
	rw.Header().Set("Content-Type", "application/json")
	for key, value := range found.Headers {
		rw.Header().Set(key, w.subst(value))
	}
	status := found.Status
	if status == 0 {
		status = 200
	}
	rw.WriteHeader(status)
	_, _ = rw.Write([]byte(w.subst(found.Body)))
}

func newWorld(input worldInput) (*world, error) {
	w := &world{input: input, core: map[string]runtime.Object{}}
	w.scheme = runtime.NewScheme()
	_ = v1alpha1.AddToScheme(w.scheme)
	_ = corev1.AddToScheme(w.scheme)
	if input.Routes != nil {
		w.server = httptest.NewServer(http.HandlerFunc(w.serve))
	}
	builder := fake.NewClientBuilder().WithScheme(w.scheme).
		WithStatusSubresource(&v1alpha1.ApplicationSet{}).
		WithIndex(&v1alpha1.Application{}, ".metadata.controller", controllers.ZZControllerIndexer).
		WithInterceptorFuncs(interceptor.Funcs{List: func(ctx context.Context, c client.WithWatch, list client.ObjectList, opts ...client.ListOption) error {
			if err := c.List(ctx, list, opts...); err != nil {
				return err
			}
			switch l := list.(type) {
			case *v1alpha1.ApplicationList:
				sort.SliceStable(l.Items, func(i, j int) bool { return key(&l.Items[i]) < key(&l.Items[j]) })
			case *v1alpha1.ApplicationSetList:
				sort.SliceStable(l.Items, func(i, j int) bool { return key(&l.Items[i]) < key(&l.Items[j]) })
			case *corev1.SecretList:
				sort.SliceStable(l.Items, func(i, j int) bool { return key(&l.Items[i]) < key(&l.Items[j]) })
			}
			return nil
		}})
	w.client = builder.Build()
	defaults := []runtime.Object{
		&corev1.ConfigMap{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "ConfigMap"}, ObjectMeta: metav1.ObjectMeta{Name: "argocd-cm", Namespace: argoNamespace, Labels: map[string]string{"app.kubernetes.io/part-of": "argocd"}}},
		&corev1.Secret{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Secret"}, ObjectMeta: metav1.ObjectMeta{Name: "argocd-secret", Namespace: argoNamespace, Labels: map[string]string{"app.kubernetes.io/part-of": "argocd"}}, Data: map[string][]byte{"server.secretkey": []byte("x"), "admin.password": nil}},
	}
	for _, object := range defaults {
		data, _ := json.Marshal(object)
		if err := w.apply(data); err != nil {
			return nil, err
		}
	}
	for _, raw := range input.Objects {
		if err := w.apply([]byte(w.subst(string(raw)))); err != nil {
			return nil, err
		}
	}
	return w, w.rebuild()
}

func key(o client.Object) string { return o.GetNamespace() + "/" + o.GetName() }

func (w *world) apply(raw []byte) error {
	var meta metav1.PartialObjectMetadata
	if err := json.Unmarshal(raw, &meta); err != nil {
		return err
	}
	var object client.Object
	switch meta.Kind {
	case "Application":
		object = &v1alpha1.Application{}
	case "ApplicationSet":
		object = &v1alpha1.ApplicationSet{}
	case "AppProject":
		object = &v1alpha1.AppProject{}
	case "Secret":
		object = &corev1.Secret{}
	case "ConfigMap":
		object = &corev1.ConfigMap{}
	default:
		u := &unstructured.Unstructured{}
		if err := u.UnmarshalJSON(raw); err != nil {
			return err
		}
		w.others = append(w.others, u)
		return nil
	}
	if err := json.Unmarshal(raw, object); err != nil {
		return err
	}
	switch object := object.(type) {
	case *corev1.Secret:
		if object.Data == nil {
			object.Data = map[string][]byte{}
		}
		for k, v := range object.StringData {
			object.Data[k] = []byte(v)
		}
		object.StringData = nil
		w.core["Secret/"+key(object)] = object.DeepCopy()
	case *corev1.ConfigMap:
		w.core["ConfigMap/"+key(object)] = object.DeepCopy()
	}
	ctx := context.Background()
	existing := object.DeepCopyObject().(client.Object)
	err := w.client.Get(ctx, client.ObjectKeyFromObject(object), existing)
	if err != nil {
		if err := w.client.Create(ctx, object); err != nil {
			return err
		}
	} else {
		object.SetResourceVersion(existing.GetResourceVersion())
		if err := w.client.Update(ctx, object); err != nil {
			return err
		}
	}
	if set, ok := object.(*v1alpha1.ApplicationSet); ok {
		wanted := &v1alpha1.ApplicationSet{}
		if err := json.Unmarshal(raw, wanted); err != nil {
			return err
		}
		set.Status = wanted.Status
		return w.client.Status().Update(ctx, set)
	}
	return nil
}

type repoServer struct {
	apiclient.RepoServerServiceClient
	w *world
}

func (s repoServer) answer(kind string, request any, repo *v1alpha1.Repository, revision string) (repoAnswer, error) {
	data, _ := json.Marshal(request)
	s.w.mu.Lock()
	s.w.repoRequests = append(s.w.repoRequests, kind+" "+s.w.unsubst(string(data)))
	s.w.mu.Unlock()
	found, ok := s.w.input.Repos[repo.Repo+"@"+revision]
	if !ok {
		return found, fmt.Errorf("no such repository or revision: %s@%s", repo.Repo, revision)
	}
	if found.Error != "" {
		return found, errors.New(found.Error)
	}
	return found, nil
}

func files(a repoAnswer, pattern string) map[string][]byte {
	result := map[string][]byte{}
	for path, content := range a.Files[pattern] {
		result[path] = []byte(content)
	}
	return result
}

func (s repoServer) GetGitFiles(_ context.Context, in *apiclient.GitFilesRequest, _ ...grpc.CallOption) (*apiclient.GitFilesResponse, error) {
	a, err := s.answer("gitFiles", in, in.Repo, in.Revision)
	return &apiclient.GitFilesResponse{Map: files(a, in.Path)}, err
}

func (s repoServer) GetGitDirectories(_ context.Context, in *apiclient.GitDirectoriesRequest, _ ...grpc.CallOption) (*apiclient.GitDirectoriesResponse, error) {
	a, err := s.answer("gitDirectories", in, in.Repo, in.Revision)
	return &apiclient.GitDirectoriesResponse{Paths: a.Directories}, err
}

func (s repoServer) GetOciFiles(_ context.Context, in *apiclient.OciFilesRequest, _ ...grpc.CallOption) (*apiclient.OciFilesResponse, error) {
	a, err := s.answer("ociFiles", in, in.Repo, in.Revision)
	return &apiclient.OciFilesResponse{Files: files(a, in.Glob)}, err
}

func (s repoServer) GetOciDirectories(_ context.Context, in *apiclient.OciDirectoriesRequest, _ ...grpc.CallOption) (*apiclient.OciDirectoriesResponse, error) {
	a, err := s.answer("ociDirectories", in, in.Repo, in.Revision)
	return &apiclient.OciDirectoriesResponse{Paths: a.Directories}, err
}

// The clientset is only used to refresh Applications.
type appClientset struct {
	appclientset.Interface
	client client.Client
}

func (c appClientset) ArgoprojV1alpha1() typed.ArgoprojV1alpha1Interface {
	return argoClient{client: c.client}
}

type argoClient struct {
	typed.ArgoprojV1alpha1Interface
	client client.Client
}

func (c argoClient) Applications(namespace string) typed.ApplicationInterface {
	return applications{client: c.client, namespace: namespace}
}

type applications struct {
	typed.ApplicationInterface
	client    client.Client
	namespace string
}

func (a applications) Patch(ctx context.Context, name string, pt types.PatchType, data []byte, _ metav1.PatchOptions, _ ...string) (*v1alpha1.Application, error) {
	app := &v1alpha1.Application{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: a.namespace}}
	err := a.client.Patch(ctx, app, client.RawPatch(pt, data))
	return app, err
}

// rebuild creates everything that has caches of its own.
func (w *world) rebuild() error {
	if w.stop != nil {
		w.stop()
	}
	ctx, stop := context.WithCancel(context.Background())
	w.stop = stop
	core := []runtime.Object{}
	names := []string{}
	for name := range w.core {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		core = append(core, w.core[name].DeepCopyObject())
	}
	kube := kubefake.NewSimpleClientset(core...)
	w.settings = settings.NewSettingsManager(ctx, kube, argoNamespace)
	argoDB := db.NewDB(argoNamespace, w.settings, kube)
	informer, err := settings.NewClusterInformer(kube, argoNamespace)
	if err != nil {
		return err
	}
	go informer.Run(ctx.Done())
	if !cache.WaitForCacheSync(ctx.Done(), informer.HasSynced) {
		return errors.New("no sync")
	}
	kinds := map[schema.GroupVersionResource]string{}
	for name, kind := range w.input.ListKinds {
		parts := strings.Split(name, "/")
		kinds[schema.GroupVersionResource{Group: parts[0], Version: parts[1], Resource: parts[2]}] = kind
	}
	var dynamicClient dynamic.Interface = dynfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), kinds, w.others...)
	o := w.input.Options
	allowed := make([]string, len(o.AllowedScmProviders))
	for i, url := range o.AllowedScmProviders {
		allowed[i] = w.subst(url)
	}
	scm := generators.NewSCMConfig("", allowed, !o.DisableScmProviders, false, github_app.NewAuthCredentials(argoDB.(db.RepoCredsDB)), o.TokenRefStrict)
	repos := services.NewArgoCDService(argoDB, o.Submodules, &mocks.Clientset{RepoServerServiceClient: repoServer{w: w}}, o.NewGitFileGlobbing)
	all := generators.GetGenerators(ctx, w.client, kube, argoNamespace, repos, dynamicClient, scm, informer)
	policy := v1alpha1.ApplicationsSyncPolicySync
	if o.Policy != "" {
		parsed, ok := utils.Policies[o.Policy]
		if !ok {
			return errors.New("invalid policy")
		}
		policy = parsed
	}
	max := o.MaxResourcesStatus
	c := w.client
	if o.DryRun {
		c = client.NewDryRunClient(c)
	}
	w.recorder = record.NewFakeRecorder(10000)
	w.reconciler = &controllers.ApplicationSetReconciler{
		Client: c, Scheme: w.scheme, Recorder: w.recorder, Generators: all, ArgoDB: argoDB, KubeClientset: kube,
		Policy: policy, EnablePolicyOverride: o.EnablePolicyOverride, Renderer: &utils.Render{},
		ArgoCDNamespace: argoNamespace, ApplicationSetNamespaces: o.Namespaces, EnableProgressiveSyncs: o.ProgressiveSyncs,
		GlobalPreservedAnnotations: o.PreservedAnnotations, GlobalPreservedLabels: o.PreservedLabels,
		Metrics: metrics.NewFakeAppsetMetrics(), MaxResourcesStatusCount: max, ClusterInformer: informer,
		RefreshGracePeriodSeconds: o.RefreshGraceSeconds,
	}
	w.reconciler.ProgressiveSyncManager = progressivesync.NewManager(c, c, appClientset{client: c}, w.reconciler)
	return nil
}

func (w *world) close() {
	if w.stop != nil {
		w.stop()
	}
	if w.server != nil {
		w.server.Close()
	}
}

func named(name string) types.NamespacedName {
	namespace, short, _ := strings.Cut(name, "/")
	return types.NamespacedName{Namespace: namespace, Name: short}
}

type answer struct {
	Now          string            `json:"now"`
	Error        string            `json:"error,omitempty"`
	RequeueAfter float64           `json:"requeueAfter,omitempty"`
	Reason       string            `json:"reason,omitempty"`
	Applications []json.RawMessage `json:"applications,omitempty"`
	Objects      []json.RawMessage `json:"objects,omitempty"`
	Events       []string          `json:"events,omitempty"`
	Requests     []string          `json:"requests,omitempty"`
	RepoRequests []string          `json:"repoRequests,omitempty"`
	Status       int               `json:"status,omitempty"`
	Body         string            `json:"body,omitempty"`
	Validation   map[string]string `json:"validation,omitempty"`
	Params       []parameters      `json:"params,omitempty"`
}

type parameters struct {
	Text  string            `json:"text"`
	Types map[string]string `json:"types"`
}

func (w *world) raw(object any) json.RawMessage {
	data, err := json.Marshal(object)
	if err != nil {
		panic(err)
	}
	return json.RawMessage(w.unsubst(string(data)))
}

func (w *world) dump() []json.RawMessage {
	ctx := context.Background()
	result := []json.RawMessage{}
	sets := v1alpha1.ApplicationSetList{}
	if err := w.client.List(ctx, &sets); err != nil {
		panic(err)
	}
	for i := range sets.Items {
		sets.Items[i].Kind = "ApplicationSet"
		result = append(result, w.raw(sets.Items[i]))
	}
	apps := v1alpha1.ApplicationList{}
	if err := w.client.List(ctx, &apps); err != nil {
		panic(err)
	}
	for i := range apps.Items {
		apps.Items[i].Kind = "Application"
		result = append(result, w.raw(apps.Items[i]))
	}
	return result
}

func (w *world) run(s step) (result answer) {
	ctx := context.Background()
	fail := func(err error) {
		if err != nil {
			result.Error = w.unsubst(err.Error())
		}
	}
	switch s.Op {
	case "reconcile":
		done, err := w.reconciler.Reconcile(ctx, ctrl.Request{NamespacedName: named(s.Name)})
		fail(err)
		result.RequeueAfter = done.RequeueAfter.Seconds()
		result.Objects = w.dump()
		for len(w.recorder.Events) > 0 {
			result.Events = append(result.Events, <-w.recorder.Events)
		}
	case "params":
		set := v1alpha1.ApplicationSet{}
		if err := w.client.Get(ctx, named(s.Name), &set); err != nil {
			fail(err)
			return result
		}
		for _, generator := range set.Spec.Generators {
			found, err := generators.Transform(generator, w.reconciler.Generators, set.Spec.Template, &set, map[string]any{}, w.client)
			if err != nil {
				fail(err)
				continue
			}
			for _, one := range found {
				for _, params := range one.Params {
					types := map[string]string{}
					for name, value := range params {
						types[name] = fmt.Sprintf("%T", value)
					}
					result.Params = append(result.Params, parameters{Text: w.unsubst(fmt.Sprintf("%v", params)), Types: types})
				}
			}
		}
	case "generate":
		set := v1alpha1.ApplicationSet{}
		if err := w.client.Get(ctx, named(s.Name), &set); err != nil {
			fail(err)
			return result
		}
		apps, reason, err := template.GenerateApplications(log.NewEntry(log.StandardLogger()), set, w.reconciler.Generators, w.reconciler.Renderer, w.client)
		fail(err)
		result.Reason = string(reason)
		for i := range apps {
			result.Applications = append(result.Applications, w.raw(apps[i]))
		}
		result.RequeueAfter = w.reconciler.ZZMinRequeueAfter(&set).Seconds()
		validation, err := w.reconciler.ZZValidate(ctx, apps, set)
		if err != nil {
			result.Validation = map[string]string{"": err.Error()}
		} else if len(validation) > 0 {
			result.Validation = map[string]string{}
			for name, err := range validation {
				result.Validation[name] = w.unsubst(err.Error())
			}
		}
	case "apply":
		if err := w.apply([]byte(w.subst(string(s.Object)))); err != nil {
			panic(err)
		}
		if err := w.rebuild(); err != nil {
			panic(err)
		}
	case "patch":
		var object client.Object = &v1alpha1.Application{}
		if s.Kind == "ApplicationSet" {
			object = &v1alpha1.ApplicationSet{}
		}
		id := named(s.Name)
		object.SetName(id.Name)
		object.SetNamespace(id.Namespace)
		fail(w.client.Patch(ctx, object, client.RawPatch(types.MergePatchType, []byte(w.subst(string(s.Object))))))
	case "delete":
		var object client.Object = &v1alpha1.Application{}
		if s.Kind == "ApplicationSet" {
			object = &v1alpha1.ApplicationSet{}
		}
		id := named(s.Name)
		object.SetName(id.Name)
		object.SetNamespace(id.Namespace)
		fail(w.client.Delete(ctx, object))
	case "age":
		set := v1alpha1.ApplicationSet{}
		if err := w.client.Get(ctx, named(s.Name), &set); err != nil {
			panic(err)
		}
		older := func(t *metav1.Time) {
			if t != nil {
				t.Time = t.Add(-time.Duration(s.Seconds) * time.Second)
			}
		}
		for i := range set.Status.ApplicationStatus {
			older(set.Status.ApplicationStatus[i].LastTransitionTime)
		}
		for i := range set.Status.Conditions {
			older(set.Status.Conditions[i].LastTransitionTime)
		}
		if err := w.client.Status().Update(ctx, &set); err != nil {
			panic(err)
		}
	case "webhook":
		handler, err := webhook.NewWebhookHandler(1, w.settings, w.client, w.reconciler.Generators)
		if err != nil {
			fail(err)
			return result
		}
		method := s.Method
		if method == "" {
			method = "POST"
		}
		request := httptest.NewRequest(method, "/api/webhook", strings.NewReader(w.subst(s.Body)))
		for name, value := range s.Headers {
			request.Header.Set(name, value)
		}
		recorder := httptest.NewRecorder()
		handler.Handler(recorder, request)
		handler.ZZDrain()
		result.Status = recorder.Code
		result.Body = recorder.Body.String()
		result.Objects = w.dump()
	default:
		panic("unknown step " + s.Op)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	result.Requests, w.requests = w.requests, nil
	result.RepoRequests, w.repoRequests = w.repoRequests, nil
	return result
}

func init() {
	handlers["world"] = func(p json.RawMessage) (any, error) {
		var input worldInput
		if err := json.Unmarshal(p, &input); err != nil {
			return nil, err
		}
		w, err := newWorld(input)
		if err != nil {
			return nil, err
		}
		defer w.close()
		clearEnvironment()
		for name, value := range input.Env {
			_ = os.Setenv(name, w.subst(value))
			defer func() { _ = os.Unsetenv(name) }()
		}
		results := []answer{}
		for _, s := range input.Steps {
			result := w.run(s)
			result.Now = time.Now().UTC().Format(time.RFC3339)
			results = append(results, result)
		}
		return results, nil
	}
}
