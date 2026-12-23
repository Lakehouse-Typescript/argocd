package main

import (
	"encoding/json"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/util/app/path"
)

func init() {
	handlers["application"] = func(p json.RawMessage) (any, error) {
		var q struct {
			App       v1alpha1.Application
			Other     v1alpha1.ApplicationSource
			Since     metav1.Time
			Files     []string
			Found     []v1alpha1.ApplicationCondition
			Evaluated []v1alpha1.ApplicationConditionType
		}
		if err := json.Unmarshal(p, &q); err != nil {
			return nil, err
		}
		app := &q.App
		refresh, isRefresh := app.IsRefreshRequested()
		if !isRefresh {
			refresh = ""
		}
		isHydrate, hydrate := app.IsHydrateRequested()
		if !isHydrate {
			hydrate = ""
		}
		source := app.Spec.GetSource()
		paths := path.GetSourceRefreshPaths(app, source)
		r := map[string]any{
			"instance": app.InstanceName("argocd"), "qualified": app.QualifiedName(), "project": app.Spec.GetProject(),
			"multi": app.Spec.HasMultipleSources(), "source": source, "sources": app.Spec.GetSources(),
			"same": source.Equals(&q.Other), "ref": source.IsRef(), "chart": source.IsHelm(), "oci": source.IsOCI(),
			"revisions": app.Status.GetRevisions(),
			"expired":   app.Status.Expired(time.Hour), "refresh": refresh, "hydrate": hydrate,
			"confirmed": app.IsDeletionConfirmed(q.Since.Time), "namespaceChanged": app.HasChangedManagedNamespaceMetadata(),
			"cascade": app.CascadedDeletion(), "preDelete": app.HasPreDeleteFinalizer(), "postDelete": app.HasPostDeleteFinalizer(),
			"policy": app.GetPropagationPolicy(),
			"paths":  paths, "relevant": path.AppFilesHaveChanged(paths, q.Files),
		}
		if sources := app.Spec.GetSources(); len(sources) > 0 {
			r["comparedTo"] = app.Spec.BuildComparedToStatus(sources)
		}
		evaluated := map[v1alpha1.ApplicationConditionType]bool{}
		for _, t := range q.Evaluated {
			evaluated[t] = true
		}
		app.Status.SetConditions(q.Found, evaluated)
		conditions := []any{}
		for _, c := range app.Status.Conditions {
			if c.LastTransitionTime == nil {
				conditions = append(conditions, []string{c.Type, c.Message})
				continue
			}
			t := c.LastTransitionTime.UTC().Format(time.RFC3339)
			if time.Since(c.LastTransitionTime.Time) < time.Hour {
				t = "now"
			}
			conditions = append(conditions, []string{c.Type, c.Message, t})
		}
		r["conditions"] = conditions
		return r, nil
	}
}
