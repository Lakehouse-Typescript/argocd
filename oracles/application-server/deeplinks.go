package main

import (
	"encoding/json"

	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/server/deeplinks"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

func init() {
	on("deepLinks", func(p struct {
		Name        string
		Application *v1alpha1.Application
		Project     *v1alpha1.AppProject
		Cluster     *v1alpha1.Cluster
		Resource    json.RawMessage
		Links       []struct {
			URL, Title             string
			Description, IconClass *string
			Condition              *string
		}
	}) (any, error) {
		var app, project, cluster, resource *unstructured.Unstructured
		var err error
		if p.Application != nil {
			if app, err = kube.ToUnstructured(p.Application); err != nil {
				return nil, err
			}
		}
		if p.Project != nil {
			if project, err = kube.ToUnstructured(p.Project); err != nil {
				return nil, err
			}
		}
		if p.Cluster != nil {
			if cluster, err = deeplinks.SanitizeCluster(p.Cluster); err != nil {
				return nil, err
			}
		}
		if len(p.Resource) > 0 {
			resource = &unstructured.Unstructured{}
			if err := resource.UnmarshalJSON(p.Resource); err != nil {
				return nil, err
			}
		}
		var links []settings.DeepLink
		for _, l := range p.Links {
			links = append(links, settings.DeepLink{URL: l.URL, Title: l.Title, Description: l.Description, IconClass: l.IconClass, Condition: l.Condition})
		}
		response, problems := deeplinks.EvaluateDeepLinksResponse(deeplinks.CreateDeepLinksObject(resource, app, cluster, project), p.Name, links)
		return map[string]any{"items": response.Items, "errors": problems}, nil
	})
}
