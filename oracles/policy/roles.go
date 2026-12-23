package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"sort"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/cache"

	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube/kubetest"
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	applisters "github.com/argoproj/argo-cd/v3/pkg/client/listers/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/reposerver/apiclient"
	"github.com/argoproj/argo-cd/v3/reposerver/apiclient/mocks"
	"github.com/argoproj/argo-cd/v3/util/argo"
	"github.com/argoproj/argo-cd/v3/util/db"
)

func init() {
	handlers["roleTokens"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			Project  v1alpha1.AppProject
			Role, ID string
			IssuedAt int64
		}](p)
		res := map[string]any{}
		note := func(name string, value any, err error) {
			if err != nil {
				value = err.Error()
			}
			res[name] = value
		}
		valid, _, err := a.Project.GetJWTToken(a.Role, a.IssuedAt, a.ID)
		note("valid", valid, err)
		note("isNew", true, a.Project.ValidateJWTTokenID(a.Role, a.ID))
		_, index, err := a.Project.GetRoleByName(a.Role)
		if err == nil {
			err = a.Project.RemoveJWTToken(index, a.IssuedAt, a.ID)
		}
		a.Project.NormalizePolicies()
		note("removed", a.Project, err)
		return res, nil
	}
	handlers["audit"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			App      *v1alpha1.Application
			AppSet   *v1alpha1.ApplicationSet
			Project  *v1alpha1.AppProject
			Resource *v1alpha1.ResourceNode
			Enabled  []string
			Reason   string
			Type     string
			User     string
			Labels   map[string]string
		}](p)
		client := fake.NewClientset()
		logger := argo.NewAuditLogger(client, "argocd", "argocd-server", a.Enabled)
		info := argo.EventInfo{Reason: a.Reason, Type: a.Type}
		switch {
		case a.App != nil:
			logger.LogAppEvent(a.App, info, "a message", a.User, a.Labels)
		case a.AppSet != nil:
			logger.LogAppSetEvent(a.AppSet, info, "a message", a.User)
		case a.Project != nil:
			logger.LogAppProjEvent(a.Project, info, "a message", a.User)
		default:
			logger.LogResourceEvent(a.Resource, info, "a message", a.User)
		}
		events, err := client.CoreV1().Events("").List(context.Background(), metav1.ListOptions{})
		return events.Items, err
	}
}

func init() {
	handlers["keyPair"] = func(p json.RawMessage) (any, error) {
		a := args[struct{ Certificate, PrivateKey, Host string }](p)
		pair, err := tls.X509KeyPair([]byte(a.Certificate), []byte(a.PrivateKey))
		if err != nil {
			return nil, err
		}
		leaf := pair.Leaf
		roots := x509.NewCertPool()
		roots.AddCert(leaf)
		_, err = leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: a.Host, KeyUsages: leaf.ExtKeyUsage})
		if err != nil {
			return nil, fmt.Errorf("verification: %w", err)
		}
		ips := []string{}
		for _, ip := range leaf.IPAddresses {
			ips = append(ips, ip.String())
		}
		return map[string]any{
			"names": leaf.DNSNames, "ips": ips, "organization": leaf.Subject.Organization, "isCa": leaf.IsCA,
			"usage": leaf.ExtKeyUsage, "keyUsage": leaf.KeyUsage, "algorithm": leaf.SignatureAlgorithm.String(),
			"seconds": int64(leaf.NotAfter.Sub(leaf.NotBefore).Seconds()), "extensions": len(leaf.Extensions),
		}, nil
	}
}

func init() {
	handlers["projects"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			World    world
			Projects []*v1alpha1.AppProject
			Apps     []*v1alpha1.Application
		}](p)
		mgr, client, stop := a.World.open()
		defer stop()
		d := db.NewDB("argocd", mgr, client)
		indexer := cache.NewIndexer(cache.MetaNamespaceKeyFunc, cache.Indexers{cache.NamespaceIndex: cache.MetaNamespaceIndexFunc})
		for _, project := range a.Projects {
			if err := indexer.Add(project); err != nil {
				return nil, err
			}
		}
		lister := applisters.NewAppProjectLister(indexer)
		ctx := context.Background()
		res := []any{}
		for _, app := range a.Apps {
			answer := answers{}
			project, err := argo.GetAppProject(ctx, app, lister, "argocd", mgr, d)
			answer.add("project", project, err)
			scoped, repos, clusters, err := argo.GetAppProjectWithScopedResources(ctx, app.Spec.GetProject(), lister, "argocd", mgr, d)
			sort.Slice(repos, func(i, j int) bool { return repos[i].Repo < repos[j].Repo })
			sort.Slice(clusters, func(i, j int) bool { return clusters[i].Server < clusters[j].Server })
			urls, servers := []string{}, []string{}
			for _, r := range repos {
				urls = append(urls, r.Repo)
			}
			for _, c := range clusters {
				servers = append(servers, c.Server)
			}
			answer.add("scoped", map[string]any{"project": scoped, "repositories": urls, "clusters": servers}, err)
			res = append(res, answer)
		}
		return res, nil
	}
	handlers["names"] = func(p json.RawMessage) (any, error) {
		name := args[string](p)
		return []bool{argo.IsValidPodName(name), argo.IsValidNamespaceName(name), argo.IsValidContainerName(name)}, nil
	}
}

type scriptedError struct {
	Code    codes.Code
	Message string
}

// scriptedRepoClient writes down requests and fails as often as the script says so.
type scriptedRepoClient struct {
	apiclient.RepoServerServiceClient
	Tests, Generations []*scriptedError
	requests           []any
}

func (c *scriptedRepoClient) next(script *[]*scriptedError, request any) error {
	text, err := json.Marshal(request)
	if err != nil {
		panic(err)
	}
	c.requests = append(c.requests, json.RawMessage(text))
	if len(*script) == 0 {
		return nil
	}
	e := (*script)[0]
	*script = (*script)[1:]
	if e == nil {
		return nil
	}
	return status.Error(e.Code, e.Message)
}

func (c *scriptedRepoClient) TestRepository(_ context.Context, r *apiclient.TestRepositoryRequest, _ ...grpc.CallOption) (*apiclient.TestRepositoryResponse, error) {
	return &apiclient.TestRepositoryResponse{}, c.next(&c.Tests, r)
}

func (c *scriptedRepoClient) GenerateManifest(_ context.Context, r *apiclient.ManifestRequest, _ ...grpc.CallOption) (*apiclient.ManifestResponse, error) {
	return &apiclient.ManifestResponse{}, c.next(&c.Generations, r)
}

func init() {
	handlers["validateRepo"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			World   world
			App     v1alpha1.Application
			Project v1alpha1.AppProject
			Client  scriptedRepoClient
		}](p)
		mgr, client, stop := a.World.open()
		defer stop()
		d := db.NewDB("argocd", mgr, client)
		kubectl := &kubetest.MockKubectlCmd{Version: "v1.37.4", APIResources: []kube.APIResourceInfo{{
			GroupKind:            schema.GroupKind{Group: "apps", Kind: "Deployment"},
			GroupVersionResource: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"},
		}, {
			GroupKind:            schema.GroupKind{Kind: "Pod"},
			GroupVersionResource: schema.GroupVersionResource{Version: "v1", Resource: "pods"},
		}}}
		conditions, err := argo.ValidateRepo(context.Background(), &a.App, &mocks.Clientset{RepoServerServiceClient: &a.Client}, d, kubectl, &a.Project, mgr)
		return map[string]any{
			"conditions": conditions, "error": text(err), "code": status.Code(err).String(), "requests": a.Client.requests,
		}, nil
	}
}

func init() {
	handlers["sanitized"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			Cluster    v1alpha1.Cluster
			Repository v1alpha1.Repository
		}](p)
		return map[string]any{"cluster": a.Cluster.Sanitized(), "repository": a.Repository.Normalize().Sanitized()}, nil
	}
}
