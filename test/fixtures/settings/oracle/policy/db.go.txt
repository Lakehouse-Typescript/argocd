package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/cache"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/util/argo"
	"github.com/argoproj/argo-cd/v3/util/db"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

type step struct {
	Op           string
	Write        bool
	Server       string
	Name         string
	URL          string
	Project      string
	Type         string
	Upsert       bool
	KeyData      string
	Cluster      *v1alpha1.Cluster
	Repository   *v1alpha1.Repository
	Credentials  *v1alpha1.RepoCreds
	Certificates []v1alpha1.RepositoryCertificate
	Selector     *db.CertificateListSelector
	Destination  *v1alpha1.ApplicationDestination
}

func withoutTime(cs ...*v1alpha1.Cluster) []*v1alpha1.Cluster {
	for _, c := range cs {
		if c != nil {
			c.Info.ConnectionState.ModifiedAt = nil
		}
	}
	return cs
}

func (s step) run(ctx context.Context, d db.ArgoDB) (any, error) {
	one := func(c *v1alpha1.Cluster, err error) (any, error) {
		withoutTime(c)
		return c, err
	}
	repos := func(rs []*v1alpha1.Repository, err error) (any, error) {
		for _, r := range rs {
			r.ConnectionState.ModifiedAt = nil
		}
		sort.Slice(rs, func(i, j int) bool {
			a, _ := json.Marshal(rs[i])
			b, _ := json.Marshal(rs[j])
			return string(a) < string(b)
		})
		return rs, err
	}
	certs := func(l *v1alpha1.RepositoryCertificateList, err error) (any, error) {
		if err != nil {
			return nil, err
		}
		return l.Items, nil
	}
	switch s.Op {
	case "listClusters":
		l, err := d.ListClusters(ctx)
		if err != nil {
			return nil, err
		}
		res := []*v1alpha1.Cluster{}
		for i := range l.Items {
			res = append(res, &l.Items[i])
		}
		withoutTime(res...)
		sort.Slice(res, func(i, j int) bool { return res[i].Server+"\n"+res[i].Name < res[j].Server+"\n"+res[j].Name })
		return res, nil
	case "getCluster":
		return one(d.GetCluster(ctx, s.Server))
	case "createCluster":
		return one(d.CreateCluster(ctx, s.Cluster))
	case "updateCluster":
		return one(d.UpdateCluster(ctx, s.Cluster))
	case "deleteCluster":
		return nil, d.DeleteCluster(ctx, s.Server)
	case "clusterServersByName":
		l, err := d.GetClusterServersByName(ctx, s.Name)
		sort.Strings(l)
		return l, err
	case "projectClusters":
		l, err := d.GetProjectClusters(ctx, s.Project)
		sort.Slice(l, func(i, j int) bool { return l[i].Server < l[j].Server })
		return withoutTime(l...), err
	case "destinationCluster":
		return one(argo.GetDestinationCluster(ctx, *s.Destination, d))
	case "getRepository":
		if s.Write {
			return d.GetWriteRepository(ctx, s.URL, s.Project)
		}
		return d.GetRepository(ctx, s.URL, s.Project)
	case "listRepositories":
		if s.Write {
			return repos(d.ListWriteRepositories(ctx))
		}
		switch s.Type {
		case "helm":
			return repos(d.ListHelmRepositories(ctx))
		case "oci":
			return repos(d.ListOCIRepositories(ctx))
		}
		return repos(d.ListRepositories(ctx))
	case "projectRepositories":
		if s.Write {
			return repos(d.GetProjectWriteRepositories(s.Project))
		}
		return repos(d.GetProjectRepositories(s.Project))
	case "repositoryExists":
		if s.Write {
			return d.WriteRepositoryExists(ctx, s.URL, s.Project)
		}
		return d.RepositoryExists(ctx, s.URL, s.Project)
	case "createRepository":
		if s.Write {
			return d.CreateWriteRepository(ctx, s.Repository)
		}
		return d.CreateRepository(ctx, s.Repository)
	case "updateRepository":
		if s.Write {
			return d.UpdateWriteRepository(ctx, s.Repository)
		}
		return d.UpdateRepository(ctx, s.Repository)
	case "deleteRepository":
		if s.Write {
			return nil, d.DeleteWriteRepository(ctx, s.URL, s.Project)
		}
		return nil, d.DeleteRepository(ctx, s.URL, s.Project)
	case "listCredentials":
		var l []string
		var err error
		if s.Write {
			l, err = d.ListWriteRepositoryCredentials(ctx)
		} else {
			l, err = d.ListRepositoryCredentials(ctx)
		}
		sort.Strings(l)
		return l, err
	case "allCredentials":
		var l []*v1alpha1.RepoCreds
		var err error
		if s.Type == "oci" {
			l, err = d.GetAllOCIRepositoryCredentials(ctx)
		} else {
			l, err = d.GetAllHelmRepositoryCredentials(ctx)
		}
		sort.Slice(l, func(i, j int) bool { return l[i].URL < l[j].URL })
		return l, err
	case "getCredentials":
		if s.Write {
			return d.GetWriteRepositoryCredentials(ctx, s.URL)
		}
		return d.GetRepositoryCredentials(ctx, s.URL)
	case "createCredentials":
		if s.Write {
			return d.CreateWriteRepositoryCredentials(ctx, s.Credentials)
		}
		return d.CreateRepositoryCredentials(ctx, s.Credentials)
	case "updateCredentials":
		if s.Write {
			return d.UpdateWriteRepositoryCredentials(ctx, s.Credentials)
		}
		return d.UpdateRepositoryCredentials(ctx, s.Credentials)
	case "deleteCredentials":
		if s.Write {
			return nil, d.DeleteWriteRepositoryCredentials(ctx, s.URL)
		}
		return nil, d.DeleteRepositoryCredentials(ctx, s.URL)
	case "listCertificates":
		return certs(d.ListRepoCertificates(ctx, s.Selector))
	case "createCertificates":
		return certs(d.CreateRepoCertificate(ctx, &v1alpha1.RepositoryCertificateList{Items: s.Certificates}, s.Upsert))
	case "removeCertificates":
		return certs(d.RemoveRepoCertificates(ctx, s.Selector))
	case "listKeys":
		return d.ListConfiguredGPGPublicKeys(ctx)
	case "addKey":
		added, skipped, err := d.AddGPGPublicKey(ctx, s.KeyData)
		sort.Strings(skipped)
		return map[string]any{"added": added, "skipped": skipped}, err
	case "deleteKey":
		return nil, d.DeleteGPGPublicKey(ctx, s.Name)
	}
	panic("no step " + s.Op)
}

func textOf(value any) string {
	text, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return string(text)
}

// contentOf is what the caches have of a secret: those of clusters are kept as clusters if they can be read.
func contentOf(s *corev1.Secret) string {
	if s.Labels["argocd.argoproj.io/secret-type"] == "cluster" {
		if cluster, err := db.SecretToCluster(s); err == nil {
			return textOf(cluster)
		}
	}
	return textOf([]any{s.Data, s.Labels, s.Annotations})
}

// settle waits until the caches have what is in the fake cluster. After a write the original starts its caches again, and
// the fake client then loses an object now and then that is created between its list and its watch.
func settle(mgr *settings.SettingsManager, client *fake.Clientset) {
	why := ""
	isCurrent := func() bool {
		stored, err := client.CoreV1().Secrets("argocd").List(context.Background(), metav1.ListOptions{})
		if err != nil {
			panic(err)
		}
		known := map[string]string{}
		for _, open := range []func() (cache.SharedIndexInformer, error){
			func() (cache.SharedIndexInformer, error) { i, err := mgr.GetSecretsInformer(); return i, err },
			func() (cache.SharedIndexInformer, error) { i, err := mgr.GetClusterInformer(); return i, err },
		} {
			informer, err := open()
			if err != nil {
				return false
			}
			for _, o := range informer.GetIndexer().List() {
				switch o := o.(type) {
				case *corev1.Secret:
					known[o.Name] = contentOf(o)
				case *v1alpha1.Cluster:
					known[o.ObjectMeta.Name] = textOf(o)
				}
			}
		}
		for i := range stored.Items {
			s := &stored.Items[i]
			if known[s.Name] != contentOf(s) {
				why = fmt.Sprintf("%s\n  %s\n  %s", s.Name, known[s.Name], contentOf(s))
				return false
			}
		}
		maps, err := client.CoreV1().ConfigMaps("argocd").List(context.Background(), metav1.ListOptions{})
		if err != nil {
			panic(err)
		}
		for i := range maps.Items {
			cm, err := mgr.GetConfigMapByName(maps.Items[i].Name)
			// An empty map and none are the same.
			if err != nil || (len(cm.Data)+len(maps.Items[i].Data) > 0 && textOf(cm.Data) != textOf(maps.Items[i].Data)) {
				why = "config map " + maps.Items[i].Name
				return false
			}
		}
		return len(known) == len(stored.Items)
	}
	for tries := 1; tries < 2000 && !isCurrent(); tries++ {
		time.Sleep(time.Millisecond)
		if tries == 1999 {
			fmt.Fprintln(os.Stderr, "UNSETTLED", why)
		}
		if tries%100 == 0 {
			_ = mgr.ResyncInformers()
		}
	}
}

func init() {
	handlers["db"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			World world
			Steps []step
		}](p)
		mgr, client, stop := a.World.open()
		defer stop()
		ctx := context.Background()
		d := db.NewDB("argocd", mgr, client)
		results := []any{}
		for _, s := range a.Steps {
			settle(mgr, client)
			r, err := func() (r any, err error) {
				defer func() {
					if e := recover(); e != nil {
						err = fmt.Errorf("PANIC: %v", e)
					}
				}()
				return s.run(ctx, d)
			}()
			if err != nil {
				results = append(results, map[string]any{"error": err.Error()})
			} else {
				// Results are pointers into what later steps change.
				text, err := json.Marshal(r)
				if err != nil {
					panic(err)
				}
				results = append(results, map[string]any{"result": json.RawMessage(text)})
			}
		}
		secrets, err := client.CoreV1().Secrets("argocd").List(ctx, metav1.ListOptions{})
		if err != nil {
			return nil, err
		}
		stored := map[string]any{}
		for _, s := range secrets.Items {
			data := map[string]string{}
			for k, v := range s.Data {
				data[k] = string(v)
			}
			stored[s.Name] = map[string]any{"labels": s.Labels, "annotations": s.Annotations, "data": data}
		}
		maps := map[string]any{}
		configMaps, err := client.CoreV1().ConfigMaps("argocd").List(ctx, metav1.ListOptions{})
		if err != nil {
			return nil, err
		}
		for _, cm := range configMaps.Items {
			maps[cm.Name] = cm.Data
		}
		return map[string]any{"results": results, "secrets": stored, "configMaps": maps}, nil
	}
	handlers["secretName"] = func(p json.RawMessage) (any, error) {
		return db.URIToSecretName("cluster", args[string](p))
	}
	handlers["clusterHash"] = func(p json.RawMessage) (any, error) {
		c := args[v1alpha1.Cluster](p)
		return fmt.Sprint(c.HashIdentity(0)), nil
	}
}
