// Asks the original's caches: every line is a session with its own flags and environment that runs some steps against a
// Redis (miniredis, or a real one when the flags name it) and tells what they returned and what is stored afterwards.
package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"time"
	_ "unsafe"

	"github.com/alicebob/miniredis/v2"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/redis/go-redis/v9"
	"github.com/sirupsen/logrus"
	"github.com/spf13/cobra"

	appv1 "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	repocache "github.com/argoproj/argo-cd/v3/reposerver/cache"
	servercache "github.com/argoproj/argo-cd/v3/server/cache"
	cacheutil "github.com/argoproj/argo-cd/v3/util/cache"
	appstatecache "github.com/argoproj/argo-cd/v3/util/cache/appstate"
	"github.com/argoproj/argo-cd/v3/util/session"
)

//go:linkname treeShardSize github.com/argoproj/argo-cd/v3/util/cache/appstate.treeShardSize
var treeShardSize int64

type entry struct {
	Data  string `json:"data"`
	TTLMs int64  `json:"ttlMs"`
}

type step struct {
	Op      string          `json:"op"`
	Key     string          `json:"key"`
	Project string          `json:"project"`
	Value   json.RawMessage `json:"value"`
	TTLMs   int64           `json:"ttlMs"`
}

type sessionRequest struct {
	Env           map[string]string `json:"env"`
	Flags         []string          `json:"flags"`
	FlagPrefix    string            `json:"flagPrefix"`
	TreeShardSize int64             `json:"treeShardSize"`
	TwoLevel      bool              `json:"twoLevel"`
	Load          map[string]entry  `json:"load"`
	Steps         []step            `json:"steps"`
}

type outcome struct {
	Value any    `json:"value,omitempty"`
	Error string `json:"error,omitempty"`
}

func failed(err error) outcome { return outcome{Error: err.Error()} }

func decode[T any](raw json.RawMessage) T {
	var value T
	if err := json.Unmarshal(raw, &value); err != nil {
		panic(err)
	}
	return value
}

func setEnv(env map[string]string) func() {
	for k, v := range env {
		os.Setenv(k, v)
	}
	return func() {
		for k := range env {
			os.Unsetenv(k)
		}
	}
}

type caches struct {
	server *servercache.Cache
	app    *appstatecache.Cache
	cache  *cacheutil.Cache
	client cacheutil.CacheClient
	redis  *redis.Client
	watch  map[string]chan struct{}
}

func (c *caches) repo() *repocache.Cache {
	return repocache.NewCache(c.cache, 24*time.Hour, 3*time.Minute, time.Second)
}

func (c *caches) run(s step) outcome {
	ttl := time.Duration(s.TTLMs) * time.Millisecond
	isNull := len(s.Value) == 0 || string(s.Value) == "null"
	result := func(value any, err error) outcome {
		if err != nil {
			return failed(err)
		}
		return outcome{Value: value}
	}
	switch s.Op {
	case "setManagedResources":
		if isNull {
			return result(nil, c.app.SetAppManagedResources(s.Key, nil))
		}
		return result(nil, c.app.SetAppManagedResources(s.Key, decode[[]*appv1.ResourceDiff](s.Value)))
	case "getManagedResources":
		value := []*appv1.ResourceDiff{}
		err := c.server.GetAppManagedResources(s.Key, &value)
		return result(value, err)
	case "setTree":
		if isNull {
			return result(nil, c.app.SetAppResourcesTree(s.Key, nil))
		}
		tree := decode[appv1.ApplicationTree](s.Value)
		return result(nil, c.app.SetAppResourcesTree(s.Key, &tree))
	case "getTree":
		tree := appv1.ApplicationTree{}
		err := c.server.GetAppResourcesTree(s.Key, &tree)
		return result(tree, err)
	case "setClusterInfo":
		if isNull {
			return result(nil, c.app.SetClusterInfo(s.Key, nil))
		}
		info := decode[appv1.ClusterInfo](s.Value)
		return result(nil, c.app.SetClusterInfo(s.Key, &info))
	case "getClusterInfo":
		info := appv1.ClusterInfo{}
		err := c.server.GetClusterInfo(s.Key, &info)
		return result(info, err)
	case "setConnectionState":
		if isNull {
			return result(nil, c.server.SetRepoConnectionState(s.Key, s.Project, nil))
		}
		state := decode[appv1.ConnectionState](s.Value)
		return result(nil, c.server.SetRepoConnectionState(s.Key, s.Project, &state))
	case "getConnectionState":
		state, err := c.server.GetRepoConnectionState(s.Key, s.Project)
		return result(state, err)
	case "invalidate":
		c.app.InvalidateAppLocalState(s.Key)
		return outcome{}
	case "setItem", "setItemIfAbsent":
		return result(nil, c.cache.SetItem(s.Key, decode[any](s.Value), &cacheutil.CacheActionOpts{Expiration: ttl, DisableOverwrite: s.Op == "setItemIfAbsent"}))
	case "getItem":
		var value any
		err := c.cache.GetItem(s.Key, &value)
		return result(value, err)
	case "deleteItem":
		return result(nil, c.cache.SetItem(s.Key, "", &cacheutil.CacheActionOpts{Delete: true}))
	case "renameItem":
		return result(nil, c.cache.RenameItem(s.Key, s.Project, ttl))
	case "setRaw":
		return result(nil, c.client.Set(&cacheutil.Item{Key: s.Key, Object: decode[any](s.Value), CacheActionOpts: cacheutil.CacheActionOpts{Expiration: ttl}}))
	case "getRaw":
		var value any
		err := c.client.Get(s.Key, &value)
		return result(value, err)
	case "setGitReferences":
		refs := []*plumbing.Reference{}
		for _, pair := range decode[[][2]string](s.Value) {
			refs = append(refs, plumbing.NewReferenceFromStrings(pair[0], pair[1]))
		}
		return result(nil, c.repo().SetGitReferences(s.Key, refs))
	case "getGitReferences":
		refs := []*plumbing.Reference{}
		lock, err := c.repo().GetGitReferences(s.Key, &refs)
		pairs := [][2]string{}
		for _, ref := range refs {
			pairs = append(pairs, ref.Strings())
		}
		return result(map[string]any{"lock": lock, "references": pairs}, err)
	case "setApps":
		return result(nil, c.repo().SetApps(s.Key, s.Project, decode[map[string]string](s.Value)))
	case "getApps":
		apps, err := c.repo().ListApps(s.Key, s.Project)
		return result(apps, err)
	case "setRevisionMetadata":
		metadata := decode[appv1.RevisionMetadata](s.Value)
		return result(nil, c.repo().SetRevisionMetadata(s.Key, s.Project, &metadata))
	case "getRevisionMetadata":
		metadata, err := c.repo().GetRevisionMetadata(s.Key, s.Project)
		return result(metadata, err)
	case "setHelmIndex":
		return result(nil, c.repo().SetHelmIndex(s.Key, []byte(decode[string](s.Value))))
	case "setOciTags":
		return result(nil, c.repo().SetOCITags(s.Key, []byte(decode[string](s.Value))))
	case "revokeToken":
		storage := session.NewUserStateStorage(c.redis)
		return result(nil, storage.RevokeToken(context.Background(), s.Key, ttl))
	case "isTokenRevoked":
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		storage := session.NewUserStateStorage(c.redis)
		storage.Init(ctx)
		time.Sleep(200 * time.Millisecond)
		return outcome{Value: storage.IsTokenRevoked(s.Key)}
	case "watch":
		// Starts to follow an application; "awaitChange" waits for a change.
		changes := make(chan struct{}, 100)
		c.watch[s.Key] = changes
		go func() {
			_ = c.server.OnAppResourcesTreeChanged(context.Background(), s.Key, func() error { changes <- struct{}{}; return nil })
		}()
		time.Sleep(200 * time.Millisecond)
		return outcome{}
	case "awaitChange":
		select {
		case <-c.watch[s.Key]:
			return outcome{Value: true}
		case <-time.After(3 * time.Second):
			return outcome{Value: false}
		}
	}
	return outcome{Error: "unknown step " + s.Op}
}

func buildCaches(r *sessionRequest) (*caches, *cobra.Command, error) {
	cmd := &cobra.Command{}
	c := &caches{watch: map[string]chan struct{}{}}
	opts := cacheutil.Options{OnClientCreated: func(client *redis.Client) { c.redis = client }}
	source := servercache.AddCacheFlagsToCmd(cmd, opts)
	var second func() (*repocache.Cache, error)
	if r.FlagPrefix != "" {
		second = repocache.AddCacheFlagsToCmd(cmd, cacheutil.Options{FlagPrefix: r.FlagPrefix, OnClientCreated: func(client *redis.Client) { c.redis = client }})
	}
	if err := cmd.ParseFlags(r.Flags); err != nil {
		return nil, cmd, err
	}
	server, err := source()
	if err != nil {
		return nil, cmd, err
	}
	if second != nil {
		if _, err := second(); err != nil {
			return nil, cmd, err
		}
	}
	c.server = server
	c.cache = server.GetCache()
	if r.TwoLevel {
		c.cache.SetClient(cacheutil.NewTwoLevelClient(c.cache.GetClient(), 10*time.Minute))
	}
	c.client = c.cache.GetClient()
	appTTL, _ := cmd.Flags().GetDuration("app-state-cache-expiration")
	c.app = appstatecache.NewCache(c.cache, appTTL)
	return c, cmd, nil
}

// runSession runs the steps against a new miniredis.
func runSession(p json.RawMessage) (any, error) {
	r := decode[sessionRequest](p)
	defer setEnv(r.Env)()
	treeShardSize = r.TreeShardSize
	mr, err := miniredis.Run()
	if err != nil {
		return nil, err
	}
	defer mr.Close()
	r.Flags = append([]string{"--redis", mr.Addr()}, r.Flags...)
	for key, e := range r.Load {
		data, err := base64.StdEncoding.DecodeString(e.Data)
		if err != nil {
			return nil, err
		}
		mr.Set(key, string(data))
		if e.TTLMs > 0 {
			mr.SetTTL(key, time.Duration(e.TTLMs)*time.Millisecond)
		}
	}
	c, _, err := buildCaches(&r)
	if err != nil {
		return nil, err
	}
	defer c.redis.Close()
	sub := mr.NewSubscriber()
	defer sub.Close()
	sub.Psubscribe("*")
	published := []any{}
	results := []outcome{}
	done := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		for {
			select {
			case m := <-sub.Pmessages():
				published = append(published, []string{m.Channel, m.Message})
			case <-done:
				return
			}
		}
	}()
	for _, s := range r.Steps {
		results = append(results, c.run(s))
	}
	time.Sleep(time.Millisecond)
	close(done)
	<-finished
	entries := map[string]entry{}
	keys := mr.Keys()
	sort.Strings(keys)
	for _, key := range keys {
		value, _ := mr.Get(key)
		entries[key] = entry{Data: base64.StdEncoding.EncodeToString([]byte(value)), TTLMs: mr.TTL(key).Milliseconds()}
	}
	return map[string]any{"results": results, "entries": entries, "published": published}, nil
}

// options tells how the original reads flags and variables.
func options(p json.RawMessage) (any, error) {
	r := decode[sessionRequest](p)
	defer setEnv(r.Env)()
	c, cmd, err := buildCaches(&r)
	if err != nil {
		return nil, err
	}
	defer c.redis.Close()
	o := c.redis.Options()
	flags := map[string]any{}
	for _, name := range []string{"redis", "redisdb", "sentinel", "sentinelmaster", "default-cache-expiration", "redis-compress", "app-state-cache-expiration", "connection-status-cache-expiration"} {
		if name == "sentinel" {
			flags[name], _ = cmd.Flags().GetStringArray(name)
		} else {
			flags[name] = cmd.Flags().Lookup(name).Value.String()
		}
	}
	return map[string]any{"flags": flags, "address": o.Addr, "database": o.DB, "username": o.Username, "password": o.Password, "maxRetries": o.MaxRetries, "readTimeout": o.ReadTimeout.String(), "tls": o.TLSConfig != nil}, nil
}

var live *caches

// liveOpen connects to the Redis that the flags name; liveStep runs a step there.
func liveOpen(p json.RawMessage) (any, error) {
	r := decode[sessionRequest](p)
	defer setEnv(r.Env)()
	treeShardSize = r.TreeShardSize
	c, _, err := buildCaches(&r)
	if err != nil {
		return nil, err
	}
	live = c
	return "ok", nil
}

func liveStep(p json.RawMessage) (any, error) {
	if live == nil {
		return nil, errors.New("not open")
	}
	return live.run(decode[step](p)), nil
}

func main() {
	logrus.SetOutput(io.Discard)
	handlers := map[string]func(json.RawMessage) (any, error){"session": runSession, "options": options, "open": liveOpen, "step": liveStep}
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 1 {
			var call struct {
				Op string
				P  json.RawMessage
			}
			answer := map[string]any{}
			if e := json.Unmarshal(line, &call); e != nil {
				answer["error"] = e.Error()
			} else if result, e := handlers[call.Op](call.P); e != nil {
				answer["error"] = e.Error()
			} else {
				answer["result"] = result
			}
			data, e := json.Marshal(answer)
			if e != nil {
				data = []byte(fmt.Sprintf(`{"error":%q}`, e.Error()))
			}
			out.Write(data)
			out.WriteByte('\n')
			out.Flush()
		}
		if err != nil {
			return
		}
	}
}
