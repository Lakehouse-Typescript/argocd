package main

import (
	"fmt"
	"net/http"
	"net/http/httputil"
	"sort"

	log "github.com/sirupsen/logrus"

	"github.com/argoproj/argo-cd/v3/server/extension"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

func init() {
	// The backends of extensions, by extension and cluster, with those limits that a transport shows.
	on("extensions", func(p struct {
		Config  map[string]string
		Secrets map[string]string
		Names   []string
	}) (any, error) {
		m := extension.NewManager(log.NewEntry(log.StandardLogger()), "argocd", nil, nil, nil, nil, nil, nil)
		if err := m.UpdateExtensionRegistry(&settings.ArgoCDSettings{ExtensionConfig: p.Config, Secrets: p.Secrets}); err != nil {
			return nil, err
		}
		found := map[string]any{}
		for _, name := range p.Names {
			registry, ok := m.ProxyRegistry(name)
			if !ok {
				continue
			}
			var backends []map[string]any
			for key, proxy := range registry {
				in, err := http.NewRequest(http.MethodGet, "http://argocd.example.com/x", nil)
				if err != nil {
					return nil, err
				}
				out := in.Clone(in.Context())
				proxy.Rewrite(&httputil.ProxyRequest{In: in, Out: out})
				out.Header.Del("X-Forwarded-Host")
				out.Header.Del("X-Forwarded-Proto")
				transport := proxy.Transport.(*http.Transport)
				backends = append(backends, map[string]any{
					"key": fmt.Sprint(key), "scheme": out.URL.Scheme, "host": out.Host, "headers": out.Header,
					"maxIdle": transport.MaxIdleConns, "idleMs": transport.IdleConnTimeout.Milliseconds(),
				})
			}
			sort.Slice(backends, func(i, j int) bool { return backends[i]["key"].(string) < backends[j]["key"].(string) })
			found[name] = backends
		}
		return found, nil
	})
}
