package main

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"k8s.io/apimachinery/pkg/runtime/schema"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/util/argo"
	"github.com/argoproj/argo-cd/v3/util/db"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

type windowArgs struct {
	Windows v1alpha1.SyncWindows
	Now     time.Time
	At      time.Time
	Started *time.Time
	Manual  bool
}

// clusterDB has just the clusters of a test.
type clusterDB struct {
	db.ArgoDB
	clusters []*v1alpha1.Cluster
}

func (c *clusterDB) GetCluster(_ context.Context, server string) (*v1alpha1.Cluster, error) {
	for _, cluster := range c.clusters {
		if cluster.Server == server {
			return cluster, nil
		}
	}
	return nil, status.Errorf(codes.NotFound, "cluster %q not found", server)
}

func (c *clusterDB) GetClusterServersByName(_ context.Context, name string) ([]string, error) {
	var servers []string
	for _, cluster := range c.clusters {
		if cluster.Name == name {
			servers = append(servers, cluster.Server)
		}
	}
	return servers, nil
}

func (c *clusterDB) GetProjectClusters(_ context.Context, project string) ([]*v1alpha1.Cluster, error) {
	var clusters []*v1alpha1.Cluster
	for _, cluster := range c.clusters {
		if cluster.Project == project {
			clusters = append(clusters, cluster)
		}
	}
	return clusters, nil
}

type appArgs struct {
	App      v1alpha1.Application
	Project  v1alpha1.AppProject
	Clusters []*v1alpha1.Cluster
}

func text(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func init() {
	handlers["sourceText"] = func(p json.RawMessage) (any, error) {
		return fmt.Sprintf("%s", args[v1alpha1.ApplicationSource](p)), nil
	}
	handlers["windows"] = func(p json.RawMessage) (any, error) {
		a := args[windowArgs](p)
		v1alpha1.OracleNow = func() time.Time { return a.Now }
		result := map[string]any{}
		active, err := a.Windows.OracleActive(a.At)
		result["active"], result["activeError"] = active, text(err)
		inactive, err := a.Windows.OracleInactive(a.At)
		result["inactive"], result["inactiveError"] = inactive, text(err)
		allowed, err := a.Windows.CanSync(a.Manual, a.Started)
		result["allowed"], result["allowedError"] = allowed, text(err)
		return result, nil
	}
	handlers["validateProject"] = func(p json.RawMessage) (any, error) {
		proj := args[v1alpha1.AppProject](p)
		err := proj.ValidateProject()
		return map[string]any{"project": proj, "error": text(err)}, nil
	}
	handlers["normalizeTokens"] = func(p json.RawMessage) (any, error) {
		proj := args[v1alpha1.AppProject](p)
		changed := proj.NormalizeJWTTokens()
		return map[string]any{"project": proj, "changed": changed}, nil
	}
	handlers["permits"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			Project  v1alpha1.AppProject
			Clusters []*v1alpha1.Cluster
			Sources  []string
			Targets  []struct {
				Cluster   v1alpha1.Cluster
				Namespace string
			}
			Kinds [][4]string
		}](p)
		projectClusters := func(string) ([]*v1alpha1.Cluster, error) { return a.Clusters, nil }
		result := []bool{}
		for _, url := range a.Sources {
			result = append(result, a.Project.IsSourcePermitted(v1alpha1.ApplicationSource{RepoURL: url}))
		}
		for _, target := range a.Targets {
			ok, err := a.Project.IsDestinationPermitted(&target.Cluster, target.Namespace, projectClusters)
			if err != nil {
				return nil, err
			}
			result = append(result, ok)
		}
		for _, k := range a.Kinds {
			result = append(result, a.Project.IsGroupKindNamePermitted(schema.GroupKind{Group: k[0], Kind: k[1]}, k[2], k[3] != ""))
		}
		return result, nil
	}
	handlers["matches"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			Windows v1alpha1.SyncWindows
			Apps    []v1alpha1.Application
		}](p)
		result := []*v1alpha1.SyncWindows{}
		for i := range a.Apps {
			result = append(result, a.Windows.Matches(&a.Apps[i]))
		}
		return result, nil
	}
	handlers["validateApp"] = func(p json.RawMessage) (any, error) {
		a := args[appArgs](p)
		conditions, err := argo.ValidatePermissions(context.Background(), &a.App.Spec, &a.Project, &clusterDB{clusters: a.Clusters})
		if err != nil {
			return nil, err
		}
		result := map[string]any{
			"conditions": conditions,
			"managedBy":  argo.ValidateManagedByURL(&a.App),
			"spec":       argo.NormalizeApplicationSpec(&a.App.Spec),
		}
		if len(a.Clusters) > 0 {
			user, err := settings.DeriveServiceAccountToImpersonate(&a.Project, &a.App, a.Clusters[0])
			result["user"], result["userError"] = user, text(err)
		}
		return result, nil
	}
}
