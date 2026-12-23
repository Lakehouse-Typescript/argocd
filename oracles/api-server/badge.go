package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	appclientset "github.com/argoproj/argo-cd/v3/pkg/client/clientset/versioned/fake"
	"github.com/argoproj/argo-cd/v3/server/badge"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

func init() {
	handlers["badge"] = badges
}

var logo = regexp.MustCompile(`base64,[^"]*`)

type httpAnswer struct {
	Code    int
	Headers map[string][]string `json:",omitempty"`
	Body    string
}

func argoObjects(namespace string, config, secret map[string]string) []runtime.Object {
	data := map[string][]byte{"admin.password": []byte("test"), "server.secretkey": []byte("test")}
	for name, value := range secret {
		data[name] = []byte(value)
	}
	labels := map[string]string{"app.kubernetes.io/part-of": "argocd"}
	return []runtime.Object{
		&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "argocd-cm", Namespace: namespace, Labels: labels}, Data: config},
		&corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "argocd-secret", Namespace: namespace, Labels: labels}, Data: data},
	}
}

// badges answers queries of /api/badge.
func badges(p json.RawMessage) (any, error) {
	q := decode[struct {
		Config     map[string]string
		Namespaces []string
		Apps       []*v1alpha1.Application
		Queries    []string
	}](p)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	manager := settings.NewSettingsManager(ctx, fake.NewClientset(argoObjects("argocd", q.Config, nil)...), "argocd")
	var objects []runtime.Object
	for _, app := range q.Apps {
		objects = append(objects, app)
	}
	h := badge.NewHandler(appclientset.NewSimpleClientset(objects...), manager, "argocd", q.Namespaces)
	answers := []httpAnswer{}
	for _, query := range q.Queries {
		recorder := httptest.NewRecorder()
		request, err := http.NewRequest(http.MethodGet, "/api/badge?"+query, http.NoBody)
		if err != nil {
			return nil, err
		}
		h.ServeHTTP(recorder, request)
		body := logo.ReplaceAllString(recorder.Body.String(), "base64,")
		answers = append(answers, httpAnswer{recorder.Code, recorder.Header(), body})
	}
	return answers, nil
}
