// Oracle for the source access, manifest generation and resource tracking modules.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/sirupsen/logrus"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/reposerver/apiclient"
	"github.com/argoproj/argo-cd/v3/reposerver/cache"
	"github.com/argoproj/argo-cd/v3/reposerver/metrics"
	"github.com/argoproj/argo-cd/v3/reposerver/repository"
	apppath "github.com/argoproj/argo-cd/v3/util/app/path"
	"github.com/argoproj/argo-cd/v3/util/argo"
	cacheutil "github.com/argoproj/argo-cd/v3/util/cache"
	"github.com/argoproj/argo-cd/v3/util/cert"
	"github.com/argoproj/argo-cd/v3/util/git"
	"github.com/argoproj/argo-cd/v3/util/helm"
	iopath "github.com/argoproj/argo-cd/v3/util/io/path"
	"github.com/argoproj/argo-cd/v3/util/versions"

	"github.com/bmatcuk/doublestar/v4"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func arg[T any](p json.RawMessage) T {
	var v T
	if err := json.Unmarshal(p, &v); err != nil {
		panic(err)
	}
	return v
}

func on[T any](name string, f func(p T) (any, error)) {
	handlers[name] = func(p json.RawMessage) (any, error) { return f(arg[T](p)) }
}

func object(raw json.RawMessage) *unstructured.Unstructured {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	u := &unstructured.Unstructured{}
	// without the check for a kind that UnmarshalJSON does
	wrapped := append(append([]byte(`{"apiVersion":"v1","kind":"X","o":`), raw...), '}')
	if err := u.UnmarshalJSON(wrapped); err != nil {
		panic(err)
	}
	return &unstructured.Unstructured{Object: u.Object["o"].(map[string]any)}
}

type service struct {
	svc *repository.Service
	dir string
}

var svc *service

func getService() *service {
	if svc != nil {
		return svc
	}
	dir := os.Getenv("ORACLE_REPO_ROOT")
	if dir == "" {
		d, err := os.MkdirTemp("", "oracle-repo")
		if err != nil {
			panic(err)
		}
		dir = d
	}
	c := cache.NewCache(cacheutil.NewCache(cacheutil.NewInMemoryCache(time.Hour)), time.Hour, 3*time.Minute, 10*time.Second)
	constants := repository.RepoServerInitConstants{
		ParallelismLimit: 0,
		PauseGenerationAfterFailedGenerationAttempts: 3,
		PauseGenerationOnFailureForMinutes:           60,
		SubmoduleEnabled:                             true,
		MaxCombinedDirectoryManifestsSize:            resource.MustParse("10M"),
		StreamedManifestMaxExtractedSize:             1e9,
		StreamedManifestMaxTarSize:                   1e8,
		HelmManifestMaxExtractedSize:                 1e9,
		HelmRegistryMaxIndexSize:                     1e9,
		OCIManifestMaxExtractedSize:                  1e9,
		OCIMediaTypes:                                []string{"application/vnd.oci.image.layer.v1.tar", "application/vnd.oci.image.layer.v1.tar+gzip", "application/vnd.cncf.helm.chart.content.v1.tar+gzip"},
		EnableBuiltinGitConfig:                       true,
		HelmChartCacheExpiration:                     time.Hour,
	}
	s := repository.NewService(metrics.NewMetricsServer(), c, constants, git.NoopCredsStore{}, dir)
	if err := s.Init(); err != nil {
		panic(err)
	}
	svc = &service{svc: s, dir: dir}
	return svc
}

func call2[Req any, Res any](name string, f func(s *repository.Service, ctx context.Context, q *Req) (Res, error)) {
	handlers["service."+name] = func(p json.RawMessage) (any, error) {
		q := new(Req)
		if err := json.Unmarshal(p, q); err != nil {
			panic(err)
		}
		res, err := f(getService().svc, context.Background(), q)
		if err != nil {
			// The gRPC server does this with all errors.
			paths := regexp.MustCompile(regexp.QuoteMeta(getService().dir) + `/[^ /]*`)
			err = errors.New(paths.ReplaceAllString(err.Error(), "<path to cached source>"))
		}
		return res, err
	}
}

func init() {
	rt := argo.NewResourceTracking()
	type trackingParams struct {
		Object, Config                            json.RawMessage
		Key, App, Namespace, Method, Installation string
	}
	on("tracking.set", func(p trackingParams) (any, error) {
		o := object(p.Object)
		err := rt.SetAppInstance(o, p.Key, p.App, p.Namespace, v1alpha1.TrackingMethod(p.Method), p.Installation)
		if err != nil {
			return nil, err
		}
		return o.Object, nil
	})
	on("tracking.remove", func(p trackingParams) (any, error) {
		o := object(p.Object)
		err := rt.RemoveAppInstance(o, p.Method)
		if err != nil {
			return nil, err
		}
		return o.Object, nil
	})
	on("tracking.get", func(p trackingParams) (any, error) {
		o := object(p.Object)
		return map[string]any{
			"name":     rt.GetAppName(o, p.Key, v1alpha1.TrackingMethod(p.Method), p.Installation),
			"instance": rt.GetAppInstance(o, v1alpha1.TrackingMethod(p.Method), p.Installation),
		}, nil
	})
	on("tracking.normalize", func(p trackingParams) (any, error) {
		o := object(p.Object)
		if err := rt.Normalize(object(p.Config), o, p.Key, p.Method); err != nil {
			return nil, err
		}
		return o.Object, nil
	})
	on("tracking.parse", func(p string) (any, error) { return rt.ParseAppInstanceValue(p) })
	on("tracking.truncate", func(p string) (any, error) { return argo.TruncateLabel(p) })

	on("git.url", func(p string) (any, error) {
		ssh, user := git.IsSSHURL(p)
		org, orgErr := git.ExtractOrgFromRepoURL(p)
		hostPort := git.SSHHostWithPort(p)
		return map[string]any{
			"normalized": git.NormalizeGitURL(p), "allowInvalid": git.NormalizeGitURLAllowInvalid(p), "ssh": ssh, "user": user,
			"https": git.IsHTTPSURL(p), "http": git.IsHTTPURL(p), "sanitized": git.SanitizeRepoURL(p),
			"org": org, "orgError": fmt.Sprint(orgErr), "hostPort": hostPort,
			"helmOci": helm.IsHelmOciRepo(p), "proxyError": fmt.Sprint(git.ValidateHTTPProxyURL(p)),
		}, nil
	})
	on("git.revision", func(p string) (any, error) {
		return map[string]any{"sha": git.IsCommitSHA(p), "truncated": git.IsTruncatedCommitSHA(p), "short": git.IsShortRef(p)}, nil
	})
	on("git.references", func(p string) (any, error) {
		refs, body := git.GetReferences(logrus.NewEntry(logrus.New()), p)
		// As the repo server returns them.
		list := []v1alpha1.RevisionReference{}
		for i := range refs {
			if refs[i].Commit == nil {
				continue
			}
			list = append(list, v1alpha1.RevisionReference{Commit: &v1alpha1.CommitMetadata{
				Author:  refs[i].Commit.Author.String(),
				Date:    refs[i].Commit.Date,
				Subject: refs[i].Commit.Subject,
				Body:    refs[i].Commit.Body,
				SHA:     refs[i].Commit.SHA,
				RepoURL: refs[i].Commit.RepoURL,
			}})
		}
		return map[string]any{"references": list, "body": body}, nil
	})
	on("versions.max", func(p struct {
		Revision, Prefix string
		Tags             []string
	}) (any, error) {
		return versions.MaxVersion(p.Revision, p.Tags, p.Prefix)
	})
	on("versions.isConstraint", func(p string) (any, error) { return versions.IsConstraint(p), nil })

	on("path.path", func(p []string) (any, error) { return apppath.Path(p[0], p[1]) })
	on("path.symlinks", func(p struct {
		Root string
		Skip []string
	}) (any, error) {
		return nil, apppath.CheckOutOfBoundsSymlinks(p.Root, p.Skip...)
	})
	on("path.refresh", func(p struct {
		App     *v1alpha1.Application
		Source  v1alpha1.ApplicationSource
		Changed []string
	}) (any, error) {
		paths := apppath.GetSourceRefreshPaths(p.App, p.Source)
		return map[string]any{"paths": paths, "changed": apppath.AppFilesHaveChanged(paths, p.Changed)}, nil
	})
	on("path.valueFile", func(p struct {
		App, Root, File string
		Schemes         []string
	}) (any, error) {
		path, remote, err := iopath.ResolveValueFilePathOrUrl(p.App, p.Root, p.File, p.Schemes)
		return map[string]any{"path": path, "remote": remote}, err
	})
	on("path.directory", func(p struct{ App, Root, Dir string }) (any, error) {
		return iopath.ResolveFileOrDirectoryPath(p.App, p.Root, p.Dir)
	})
	on("doublestar.match", func(p []string) (any, error) { return doublestar.Match(p[0], p[1]) })

	on("doublestar.glob", func(p []string) (any, error) {
		found, err := doublestar.FilepathGlob(p[0] + "/" + p[1])
		for i := range found {
			found[i], _ = filepath.Rel(p[0], found[i])
		}
		return found, err
	})

	on("cert.hostname", func(p string) (any, error) {
		return []bool{cert.IsValidHostname(p, false), cert.IsValidHostname(p, true)}, nil
	})
	on("cert.tls", func(p string) (any, error) { return cert.ParseTLSCertificatesFromData(p) })
	on("cert.ssh", func(p string) (any, error) { return cert.ParseSSHKnownHostsFromData(p) })
	on("cert.fingerprint", func(p string) (any, error) { return cert.SSHFingerprintSHA256FromString(p), nil })
	on("cert.match", func(p []string) (any, error) { return cert.MatchHostName(p[0], p[1]), nil })

	on("source.sourceType", func(p v1alpha1.ApplicationSource) (any, error) { return p.ExplicitType() })
	on("env", func(p map[string]string) (any, error) {
		for k, v := range p {
			os.Setenv(k, v)
		}
		return nil, nil
	})
	on("source.integrityKey", func(p *v1alpha1.SourceIntegrity) (any, error) { return p.CacheKey(), nil })
	on("source.pluginEnv", func(p v1alpha1.ApplicationSourcePluginParameters) (any, error) { return p.Environ() })
	on("source.valuesYAML", func(p v1alpha1.ApplicationSourceHelm) (any, error) { return string(p.ValuesYAML()), nil })
	on("source.envsubst", func(p struct {
		Env  v1alpha1.Env
		Text string
	}) (any, error) {
		return p.Env.Envsubst(p.Text), nil
	})
	on("source.merge", func(p struct {
		App, Name string
		Source    *v1alpha1.ApplicationSource
	}) (any, error) {
		kind, err := repository.GetAppSourceType(context.Background(), p.Source, p.App, p.App, p.Name, nil, nil, nil)
		if err != nil {
			return nil, err
		}
		return map[string]any{"type": kind, "source": p.Source}, nil
	})
	on("helm.releaseName", func(p string) (any, error) { return nil, helm.ValidateReleaseName(p) })

	on("generate", func(p struct {
		App, Root, Revision string
		Request             *apiclient.ManifestRequest
		Local               bool
		MaxSize             string
	}) (any, error) {
		size := p.MaxSize
		if size == "" {
			size = "0"
		}
		return repository.GenerateManifests(context.Background(), p.App, p.Root, p.Revision, p.Request, p.Local, git.NoopCredsStore{}, resource.MustParse(size), nil)
	})
	call2("generateManifest", (*repository.Service).GenerateManifest)
	call2("listOciTags", (*repository.Service).ListOCITags)
	call2("listRefs", (*repository.Service).ListRefs)
	call2("listApps", (*repository.Service).ListApps)
	call2("getAppDetails", (*repository.Service).GetAppDetails)
	call2("getRevisionMetadata", (*repository.Service).GetRevisionMetadata)
	call2("getOciMetadata", (*repository.Service).GetOCIMetadata)
	call2("getRevisionChartDetails", (*repository.Service).GetRevisionChartDetails)
	call2("getHelmCharts", (*repository.Service).GetHelmCharts)
	call2("testRepository", (*repository.Service).TestRepository)
	call2("resolveRevision", (*repository.Service).ResolveRevision)
	call2("getGitFiles", (*repository.Service).GetGitFiles)
	call2("getGitDirectories", (*repository.Service).GetGitDirectories)
	call2("getOciFiles", (*repository.Service).GetOciFiles)
	call2("getOciDirectories", (*repository.Service).GetOciDirectories)
	call2("updateRevisionForPaths", (*repository.Service).UpdateRevisionForPaths)
}

func call(h handler, p json.RawMessage) (r any, err error) {
	defer func() {
		if e := recover(); e != nil {
			err = fmt.Errorf("panic: %v", e)
		}
	}()
	return h(p)
}

func main() {
	logrus.SetOutput(io.Discard)
	// Calls and answers name this directory @fixtures@, so that recordings do not depend on where it is.
	fixtures := os.Getenv("ORACLE_FIXTURES")
	// The same for the address of a server: @server@.
	server := os.Getenv("ORACLE_SERVER")
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for {
		line, err := in.ReadBytes('\n')
		if fixtures != "" {
			line = bytes.ReplaceAll(line, []byte("@fixtures@"), []byte(fixtures))
		}
		if server != "" {
			line = bytes.ReplaceAll(line, []byte("@server@"), []byte(server))
		}
		if len(line) > 1 {
			var req struct {
				Op string          `json:"op"`
				P  json.RawMessage `json:"p"`
			}
			if e := json.Unmarshal(line, &req); e != nil {
				panic(e)
			}
			h, ok := handlers[req.Op]
			resp := map[string]any{}
			if !ok {
				resp["error"] = "no op " + req.Op
			} else {
				r, e := call(h, req.P)
				resp["result"] = r
				if e != nil {
					resp["error"] = e.Error()
				}
			}
			var answer bytes.Buffer
			enc := json.NewEncoder(&answer)
			enc.SetEscapeHTML(false)
			if e := enc.Encode(resp); e != nil {
				answer.Reset()
				fmt.Fprintf(&answer, "{\"error\":%q}\n", e.Error())
			}
			text := answer.Bytes()
			if fixtures != "" {
				text = bytes.ReplaceAll(text, []byte(fixtures), []byte("@fixtures@"))
			}
			if server != "" {
				text = bytes.ReplaceAll(text, []byte(server), []byte("@server@"))
			}
			out.Write(text)
			if in.Buffered() == 0 {
				out.Flush()
			}
		}
		if err == io.EOF {
			return
		}
	}
}
