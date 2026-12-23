package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strconv"
	"sync"
	"time"

	log "github.com/sirupsen/logrus"
	"google.golang.org/grpc"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	commitclient "github.com/argoproj/argo-cd/v3/commitserver/apiclient"
	"github.com/argoproj/argo-cd/v3/controller/hydrator"
	"github.com/argoproj/argo-cd/v3/controller/hydrator/types"
	appv1 "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/reposerver/apiclient"
	"github.com/argoproj/argo-cd/v3/util/argo"
	utilio "github.com/argoproj/argo-cd/v3/util/io"
)

// orError is a value, or {"error": "..."} for a call that fails.
type orError[T any] struct {
	value T
	err   error
}

func (o *orError[T]) UnmarshalJSON(b []byte) error {
	var failure struct {
		Error *string `json:"error"`
	}
	if json.Unmarshal(b, &failure) == nil && failure.Error != nil {
		o.err = errors.New(*failure.Error)
		return nil
	}
	return json.Unmarshal(b, &o.value)
}

type revisionCheck struct {
	HasChanges bool   `json:"hasChanges"`
	Revision   string `json:"revision"`
}

type rendered struct {
	Objects []*unstructured.Unstructured `json:"objects"`
	apiclient.ManifestResponse
}

type world struct {
	Apps      []appv1.Application                   `json:"apps"`
	Projects  map[string]orError[*appv1.AppProject] `json:"projects"`
	Revisions map[string]orError[revisionCheck]     `json:"revisions"`
	Manifests map[string]orError[rendered]          `json:"manifests"`
	Metadata  orError[*appv1.RevisionMetadata]      `json:"metadata"`
	ReadRepo  orError[*appv1.Repository]            `json:"readRepo"`
	WriteRepo orError[*appv1.Repository]            `json:"writeRepo"`
	Settings  struct {
		TrackingMethod string          `json:"trackingMethod"`
		CommitTemplate orError[string] `json:"commitTemplate"`
		ReadmeTemplate orError[string] `json:"readmeTemplate"`
		AuthorName     orError[string] `json:"authorName"`
		AuthorEmail    orError[string] `json:"authorEmail"`
	} `json:"settings"`
	Commit orError[string] `json:"commit"`
	// Index of an application.
	Evaluate *int `json:"evaluate"`
	Hydrate  *int `json:"hydrate"`
}

// recorder is what the hydrator works with. It writes down all calls.
type recorder struct {
	world
	mu     sync.Mutex
	events [][]any
	key    *types.HydrationQueueKey
	apiclient.RepoServerServiceClient
}

func (r *recorder) add(event ...any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	// The hydrator changes some objects later.
	b, err := json.Marshal(event)
	if err != nil {
		panic(err)
	}
	r.events = append(r.events, decode[[]any](b))
}

func (r *recorder) GetProcessableAppProj(app *appv1.Application) (*appv1.AppProject, error) {
	p := r.Projects[app.Spec.Project]
	return p.value, p.err
}

func (r *recorder) GetProcessableApps() (*appv1.ApplicationList, error) {
	return &appv1.ApplicationList{Items: r.Apps}, nil
}

func (r *recorder) EvaluateAppRevisionsChanges(_ context.Context, app *appv1.Application, source appv1.ApplicationSource, revision string, _ *appv1.AppProject, noRevisionCache bool) (bool, string, error) {
	r.add("checkRevisions", app.QualifiedName(), source, revision, noRevisionCache)
	c := r.Revisions[app.QualifiedName()]
	if c.err == nil && c.value.Revision == "" {
		return false, "", errors.New("resolved revision is empty for dry source")
	}
	return c.value.HasChanges, c.value.Revision, c.err
}

func (r *recorder) GetRepoObjs(_ context.Context, app *appv1.Application, source appv1.ApplicationSource, revision string, _ *appv1.AppProject) ([]*unstructured.Unstructured, *apiclient.ManifestResponse, error) {
	r.add("load", app.QualifiedName(), source, revision)
	m := r.Manifests[app.QualifiedName()]
	if m.err != nil {
		return nil, nil, fmt.Errorf("failed to get repo objects: %w", m.err)
	}
	for _, obj := range m.value.Objects {
		if err := argo.NewResourceTracking().RemoveAppInstance(obj, r.Settings.TrackingMethod); err != nil {
			return nil, nil, fmt.Errorf("failed to remove the app instance value: %w", err)
		}
	}
	return m.value.Objects, &m.value.ManifestResponse, nil
}

func (r *recorder) GetWriteCredentials(_ context.Context, repoURL string, project string) (*appv1.Repository, error) {
	r.add("getWriteRepository", repoURL, project)
	return r.WriteRepo.value, r.WriteRepo.err
}

func (r *recorder) RequestAppRefresh(name string, namespace string) error {
	r.add("refresh", namespace+"/"+name)
	return nil
}

func (r *recorder) PersistHydrationStatus(orig *appv1.Application, status *appv1.SourceHydratorStatus) {
	r.add("save", orig.QualifiedName(), status)
}

func (r *recorder) RemoveHydrationAnnotations(orig *appv1.Application) {
	r.add("consumeRequest", orig.QualifiedName())
}

func (r *recorder) AddHydrationQueueItem(key types.HydrationQueueKey) { r.key = &key }

func (r *recorder) GetHydratorCommitMessageTemplate() (string, error) {
	t := r.Settings.CommitTemplate
	if t.err != nil {
		return "", fmt.Errorf("failed to get sourceHydrator commit message template key: %w", t.err)
	}
	return t.value, nil
}

func (r *recorder) GetHydratorReadmeMessageTemplate() (string, error) {
	t := r.Settings.ReadmeTemplate
	if t.err != nil {
		return "", fmt.Errorf("failed to get sourceHydrator README message template: %w", t.err)
	}
	return t.value, nil
}

func (r *recorder) GetCommitAuthorName() (string, error) {
	n := r.Settings.AuthorName
	if n.err != nil {
		return "", fmt.Errorf("failed to get commit author name: %w", n.err)
	}
	return n.value, nil
}

func (r *recorder) GetCommitAuthorEmail() (string, error) {
	e := r.Settings.AuthorEmail
	if e.err != nil {
		return "", fmt.Errorf("failed to get commit author email: %w", e.err)
	}
	return e.value, nil
}

func (r *recorder) GetRepository(_ context.Context, repoURL, project string) (*appv1.Repository, error) {
	r.add("getRepository", repoURL, project)
	return r.ReadRepo.value, r.ReadRepo.err
}

func (r *recorder) NewRepoServerClient() (utilio.Closer, apiclient.RepoServerServiceClient, error) {
	return utilio.NopCloser, r, nil
}

func (r *recorder) GetRevisionMetadata(_ context.Context, in *apiclient.RepoServerRevisionMetadataRequest, _ ...grpc.CallOption) (*appv1.RevisionMetadata, error) {
	r.add("getRevisionMetadata", in.Repo, in.Revision)
	return r.Metadata.value, r.Metadata.err
}

func (r *recorder) NewCommitServerClient() (utilio.Closer, commitclient.CommitServiceClient, error) {
	return utilio.NopCloser, r, nil
}

func (r *recorder) CommitHydratedManifests(_ context.Context, in *commitclient.CommitHydratedManifestsRequest, _ ...grpc.CallOption) (*commitclient.CommitHydratedManifestsResponse, error) {
	sort.Slice(in.Paths, func(i, j int) bool { return in.Paths[i].Path < in.Paths[j].Path })
	r.add("commit", in)
	return &commitclient.CommitHydratedManifestsResponse{HydratedSha: r.Commit.value}, r.Commit.err
}

// reasons remembers why the hydrator hydrates an application, or not. It only logs that.
type reasons struct{ last string }

func (*reasons) Levels() []log.Level { return log.AllLevels }

func (r *reasons) Fire(e *log.Entry) error {
	if reason, ok := e.Data["reason"].(string); ok {
		r.last = reason
	}
	return nil
}

var (
	relativeTime = regexp.MustCompile(`"@(\d+)"`)
	absoluteTime = regexp.MustCompile(`"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ"`)
)

// In the input "@3" stands for three minutes ago. Times of the last hour become such texts in the output.
func toAbsolute(b []byte) []byte {
	return relativeTime.ReplaceAllFunc(b, func(m []byte) []byte {
		minutes, _ := strconv.Atoi(string(m[2 : len(m)-1]))
		t := time.Now().Add(-time.Duration(minutes) * time.Minute)
		return []byte(`"` + t.UTC().Format(time.RFC3339) + `"`)
	})
}

func toRelative(b []byte) []byte {
	return absoluteTime.ReplaceAllFunc(b, func(m []byte) []byte {
		t, err := time.Parse(time.RFC3339, string(m[1:len(m)-1]))
		ago := time.Since(t)
		if err != nil || ago > time.Hour {
			return m
		}
		return fmt.Appendf(nil, `"@%d"`, int(ago.Round(time.Minute)/time.Minute))
	})
}

func init() {
	// Runs the hydrator for some applications and returns what it did.
	handlers["hydrator"] = func(p json.RawMessage) (any, error) {
		r := &recorder{world: decode[world](toAbsolute(p))}
		why := &reasons{}
		log.SetLevel(log.DebugLevel)
		log.SetOutput(io.Discard)
		log.StandardLogger().ReplaceHooks(log.LevelHooks{})
		log.AddHook(why)
		h := hydrator.NewHydrator(r, 5*time.Minute, r, r, r)
		result := map[string]any{}
		if r.Evaluate != nil {
			h.ProcessAppHydrateQueueItem(&r.Apps[*r.Evaluate])
			result["reason"] = why.last
			result["isQueued"] = r.key != nil
		} else {
			h.ProcessAppHydrateQueueItem(&appv1.Application{
				ObjectMeta: r.Apps[*r.Hydrate].ObjectMeta,
				Spec:       r.Apps[*r.Hydrate].Spec,
			})
			r.events = nil
			h.ProcessHydrationQueueItem(*r.key)
		}
		result["events"] = r.events
		b, err := json.Marshal(result)
		if err != nil {
			return nil, err
		}
		return json.RawMessage(toRelative(b)), nil
	}
}
