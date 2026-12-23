package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	livecache "github.com/argoproj/argo-cd/v3/controller/cache"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// describeConfig lists what matters for connections. Files are read, as the transport does.
func describeConfig(c *rest.Config) (any, error) {
	if err := rest.LoadTLSFiles(c); err != nil {
		return nil, err
	}
	result := map[string]any{
		"server": c.Host, "username": c.Username, "password": c.Password, "token": c.BearerToken,
		"tokenFile": c.BearerTokenFile, "insecure": c.Insecure, "serverName": c.ServerName,
		"ca": c.CAData, "cert": c.CertData, "key": c.KeyData, "disableCompression": c.DisableCompression,
		"impersonate": map[string]any{
			"userName": c.Impersonate.UserName, "uid": c.Impersonate.UID, "groups": c.Impersonate.Groups, "extra": c.Impersonate.Extra,
		},
	}
	if c.Proxy != nil {
		target, _ := url.Parse("https://example.com")
		proxy, err := c.Proxy(&http.Request{URL: target})
		if err != nil {
			return nil, err
		}
		if proxy != nil {
			result["proxy"] = proxy.String()
		}
	}
	if e := c.ExecProvider; e != nil {
		env := map[string]string{}
		for _, item := range e.Env {
			env[item.Name] = item.Value
		}
		result["exec"] = map[string]any{
			"command": e.Command, "args": e.Args, "env": env, "apiVersion": e.APIVersion, "installHint": e.InstallHint,
			"provideClusterInfo": e.ProvideClusterInfo, "interactiveMode": e.InteractiveMode, "config": e.Config,
		}
	}
	return result, nil
}

// kubeconfig writes files into a directory and builds the configuration from those whose name starts with "config".
func kubeconfig(raw json.RawMessage) (any, error) {
	var p struct {
		Directory string            `json:"directory"`
		Files     map[string]string `json:"files"`
		Paths     []string          `json:"paths"`
		Context   string            `json:"context"`
		Cluster   string            `json:"cluster"`
		User      string            `json:"user"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(p.Directory, 0o700); err != nil {
		return nil, err
	}
	defer os.RemoveAll(p.Directory)
	for name, text := range p.Files {
		if err := os.WriteFile(filepath.Join(p.Directory, name), []byte(text), 0o600); err != nil {
			return nil, err
		}
	}
	rules := &clientcmd.ClientConfigLoadingRules{}
	for _, path := range p.Paths {
		rules.Precedence = append(rules.Precedence, filepath.Join(p.Directory, path))
	}
	overrides := &clientcmd.ConfigOverrides{CurrentContext: p.Context}
	overrides.Context = clientcmdapi.Context{Cluster: p.Cluster, AuthInfo: p.User}
	loader := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(rules, overrides)
	config, err := loader.ClientConfig()
	if err != nil {
		return nil, err
	}
	described, err := describeConfig(config)
	if err != nil {
		return nil, err
	}
	namespace, _, err := loader.Namespace()
	described.(map[string]any)["namespace"] = namespace
	return described, err
}

func clusterConfig(raw json.RawMessage) (any, error) {
	var cluster v1alpha1.Cluster
	if err := json.Unmarshal(raw, &cluster); err != nil {
		return nil, err
	}
	config, err := cluster.RawRestConfig()
	if err != nil {
		return nil, err
	}
	return describeConfig(config)
}

// response tells which error the client makes of an answer of the server.
func response(raw json.RawMessage) (any, error) {
	var p struct {
		Method string            `json:"method"`
		Status int               `json:"status"`
		Header map[string]string `json:"header"`
		Body   string            `json:"body"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		for name, value := range p.Header {
			w.Header().Set(name, value)
		}
		if _, ok := p.Header["Content-Type"]; !ok {
			w.Header()["Content-Type"] = nil
		}
		w.WriteHeader(p.Status)
		_, _ = w.Write([]byte(p.Body))
	}))
	defer server.Close()
	client, err := dynamic.NewForConfig(&rest.Config{Host: server.URL})
	if err != nil {
		return nil, err
	}
	things := client.Resource(schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "things"}).Namespace("default")
	ctx := context.Background()
	object := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "example.com/v1", "kind": "Thing", "metadata": map[string]any{"name": "a"}}}
	switch p.Method {
	case "GET":
		_, err = things.Get(ctx, "a", metav1.GetOptions{})
	case "LIST":
		_, err = things.List(ctx, metav1.ListOptions{})
	case "POST":
		_, err = things.Create(ctx, object, metav1.CreateOptions{})
	case "PUT":
		_, err = things.Update(ctx, object, metav1.UpdateOptions{})
	case "DELETE":
		err = things.Delete(ctx, "a", metav1.DeleteOptions{})
	}
	if err == nil {
		return nil, nil
	}
	code := int32(0)
	if status := (apierrors.APIStatus)(nil); errors.As(err, &status) {
		code = status.Status().Code
	}
	return map[string]any{
		"message": err.Error(), "reason": string(apierrors.ReasonForError(err)), "code": code, "retryable": livecache.OracleIsRetryable(err),
	}, nil
}
