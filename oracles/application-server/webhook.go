package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/stretchr/testify/mock"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	kubetesting "k8s.io/client-go/testing"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	appclientset "github.com/argoproj/argo-cd/v3/pkg/client/clientset/versioned/fake"
	argov1 "github.com/argoproj/argo-cd/v3/pkg/client/listers/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/reposerver/apiclient"
	"github.com/argoproj/argo-cd/v3/reposerver/cache"
	servercache "github.com/argoproj/argo-cd/v3/server/cache"
	cacheutil "github.com/argoproj/argo-cd/v3/util/cache"
	"github.com/argoproj/argo-cd/v3/util/cache/appstate"
	"github.com/argoproj/argo-cd/v3/util/db/mocks"
	"github.com/argoproj/argo-cd/v3/util/settings"
	"github.com/argoproj/argo-cd/v3/util/webhook"
)

type settingsSource struct{}

func (settingsSource) GetAppInstanceLabelKey() (string, error) { return "mycompany.com/appname", nil }
func (settingsSource) GetTrackingMethod() (string, error)      { return "annotation", nil }
func (settingsSource) GetInstallationID() (string, error)      { return "", nil }

type projectLister struct {
	argov1.AppProjectNamespaceLister
	items []v1alpha1.AppProject
}

func (f projectLister) Get(name string) (*v1alpha1.AppProject, error) {
	for i := range f.items {
		if f.items[i].Name == name {
			return &f.items[i], nil
		}
	}
	return nil, errors.New("project not found")
}

type appLister struct {
	argov1.ApplicationLister
	argov1.ApplicationNamespaceLister
	namespace string
	items     []v1alpha1.Application
}

func (f appLister) Applications(namespace string) argov1.ApplicationNamespaceLister {
	f.namespace = namespace
	return f
}

func (f appLister) List(labels.Selector) ([]*v1alpha1.Application, error) {
	var res []*v1alpha1.Application
	for i := range f.items {
		if f.namespace == "" || f.items[i].Namespace == f.namespace {
			res = append(res, &f.items[i])
		}
	}
	return res, nil
}

type httpAnswer struct {
	Status int             `json:"status"`
	Body   json.RawMessage `json:"body"`
}

// fakeTransport stands for the internet.
type fakeTransport struct {
	sync.Mutex
	answers map[string]httpAnswer
	seen    []string
}

func (f *fakeTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	f.Lock()
	defer f.Unlock()
	f.seen = append(f.seen, r.Header.Get("Authorization")+" "+r.URL.String())
	a, ok := f.answers[r.URL.Scheme+"://"+r.URL.Host+r.URL.EscapedPath()]
	if q, found := f.answers[r.URL.Scheme+"://"+r.URL.Host+r.URL.EscapedPath()+"#"+r.URL.Query().Get("start")]; found {
		a, ok = q, true
	}
	if !ok {
		a = httpAnswer{Status: 404, Body: json.RawMessage(`{}`)}
	}
	return &http.Response{StatusCode: a.Status, Status: http.StatusText(a.Status), Proto: "HTTP/1.1", ProtoMajor: 1, ProtoMinor: 1,
		Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(bytes.NewReader(a.Body)), Request: r}, nil
}

type webhookCase struct {
	Secrets       map[string]string          `json:"secrets"`
	AppNamespaces []string                   `json:"appNamespaces"`
	MaxBytes      int64                      `json:"maxBytes"`
	Applications  []v1alpha1.Application     `json:"applications"`
	Projects      []v1alpha1.AppProject      `json:"projects"`
	Repositories  []*v1alpha1.Repository     `json:"repositories"`
	Cached        []struct {
		Application string `json:"application"`
		Source      int    `json:"source"`
		Revision    string `json:"revision"`
	} `json:"cached"`
	HTTP    map[string]httpAnswer `json:"http"`
	Request struct {
		Method  string            `json:"method"`
		URL     string            `json:"url"`
		Headers map[string]string `json:"headers"`
		Body    string            `json:"body"`
	} `json:"request"`
}

func attempts() map[string]float64 {
	res := map[string]float64{}
	families, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		panic(err)
	}
	for _, f := range families {
		if f.GetName() != "argocd_webhook_store_cache_attempts_total" && f.GetName() != "argocd_webhook_requests_total" {
			continue
		}
		for _, m := range f.Metric {
			key := f.GetName()
			for _, l := range m.Label {
				key += " " + l.GetValue()
			}
			res[key] = m.Counter.GetValue()
		}
	}
	return res
}

func init() {
	transport := &fakeTransport{}
	http.DefaultTransport = transport
	http.DefaultClient.Transport = transport

	on("webhook", func(p webhookCase) (any, error) {
		transport.answers, transport.seen = p.HTTP, nil
		var objects []runtime.Object
		for i := range p.Applications {
			objects = append(objects, &p.Applications[i])
		}
		clientset := appclientset.NewSimpleClientset(objects...)
		var mutex sync.Mutex
		var patches []string
		clientset.PrependReactor("patch", "applications", func(action kubetesting.Action) (bool, runtime.Object, error) {
			patch := action.(kubetesting.PatchAction)
			var body struct {
				Metadata struct {
					Annotations map[string]string `json:"annotations"`
				} `json:"metadata"`
			}
			_ = json.Unmarshal(patch.GetPatch(), &body)
			a := body.Metadata.Annotations
			mutex.Lock()
			defer mutex.Unlock()
			patches = append(patches, patch.GetNamespace()+"/"+patch.GetName()+" refresh="+a[v1alpha1.AnnotationKeyRefresh]+" hydrate="+a[v1alpha1.AnnotationKeyHydrate])
			return true, &v1alpha1.Application{}, nil
		})
		db := &mocks.ArgoDB{}
		db.EXPECT().ListRepositories(mock.Anything).Return(p.Repositories, nil).Maybe()
		db.EXPECT().GetCluster(mock.Anything, mock.Anything).Return(&v1alpha1.Cluster{Server: "https://kubernetes.default.svc", Name: "in-cluster"}, nil).Maybe()
		db.EXPECT().GetRepository(mock.Anything, mock.Anything, mock.Anything).Return(&v1alpha1.Repository{}, nil).Maybe()
		set := &settings.ArgoCDSettings{
			WebhookGitHubSecret: p.Secrets["github"], WebhookGitLabSecret: p.Secrets["gitlab"], WebhookBitbucketUUID: p.Secrets["bitbucketUuid"],
			WebhookBitbucketServerSecret: p.Secrets["bitbucketServer"], WebhookGogsSecret: p.Secrets["gogs"], WebhookHarborSecret: p.Secrets["harbor"],
			WebhookDockerHubSecret: p.Secrets["dockerHub"], WebhookAzureDevOpsUsername: p.Secrets["azureDevOpsUsername"], WebhookAzureDevOpsPassword: p.Secrets["azureDevOpsPassword"],
		}
		client := cacheutil.NewCache(cacheutil.NewInMemoryCache(time.Hour))
		repoCache := cache.NewCache(client, time.Minute, time.Minute, 10*time.Second)
		serverCache := servercache.NewCache(appstate.NewCache(client, time.Minute), time.Minute, time.Minute)
		info := &v1alpha1.ClusterInfo{ServerVersion: "1.37.0", APIVersions: []string{"v1"}}
		if err := serverCache.SetClusterInfo("https://kubernetes.default.svc", info); err != nil {
			return nil, err
		}
		projects := projectLister{items: p.Projects}
		for _, c := range p.Cached {
			for i := range p.Applications {
				app := &p.Applications[i]
				if app.Name != c.Application {
					continue
				}
				sources := app.Spec.GetSources()
				if app.Spec.SourceHydrator != nil {
					sources = append(sources, app.Spec.SourceHydrator.GetDrySource())
				}
				var integrity *v1alpha1.SourceIntegrity
				if app.Spec.Project != "" {
					if project, err := projects.Get(app.Spec.Project); err == nil {
						integrity = project.EffectiveSourceIntegrity()
					}
				}
				key := cache.NewManifestKey(c.Revision, &sources[c.Source], nil, app.Spec.Destination.Namespace, "annotation", "mycompany.com/appname", app.Name, "", integrity, info, nil)
				if err := repoCache.SetManifests(key, &cache.CachedManifestResponse{ManifestResponse: &apiclient.ManifestResponse{Revision: c.Revision, Manifests: []string{"{}"}}}); err != nil {
					return nil, err
				}
			}
		}
		if p.MaxBytes == 0 {
			p.MaxBytes = 50 * 1024 * 1024
		}
		before := attempts()
		h := webhook.NewHandler("argocd", p.AppNamespaces, 1, 1, clientset, appLister{items: p.Applications}, set, settingsSource{}, repoCache, serverCache, db, p.MaxBytes, 0, 10, projects)
		body, err := base64.StdEncoding.DecodeString(p.Request.Body)
		if err != nil {
			return nil, err
		}
		if p.Request.URL == "" {
			p.Request.URL = "/api/webhook"
		}
		r := httptest.NewRequestWithContext(context.Background(), p.Request.Method, p.Request.URL, bytes.NewReader(body))
		for name, value := range p.Request.Headers {
			r.Header.Set(name, value)
		}
		w := httptest.NewRecorder()
		h.Handler(w, r)
		// The queue for refreshes takes nothing any more once the shutdown has started.
		time.Sleep(20 * time.Millisecond)
		h.Shutdown()
		metrics := map[string]float64{}
		for name, value := range attempts() {
			if d := value - before[name]; d != 0 {
				metrics[name] = d
			}
		}
		sort.Strings(patches)
		sort.Strings(transport.seen)
		return map[string]any{"status": w.Code, "body": w.Body.String(), "patches": patches, "metrics": metrics, "requests": transport.seen}, nil
	})
	on("urlRegex", func(p struct{ URL, Text, Kind string }) (any, error) {
		f := webhook.GetWebURLRegex
		if p.Kind == "api" {
			f = webhook.GetAPIURLRegex
		}
		r, err := f(p.URL)
		if err != nil {
			return nil, err
		}
		return r.MatchString(p.Text), nil
	})
	on("compareRevisions", func(p struct{ Revision, Target string }) (any, error) {
		return webhook.CompareRevisions(p.Revision, p.Target), nil
	})
}

var _ = metav1.Now
