//go:build !ignore

package session

import (
	"net/http"
	"time"

	"github.com/argoproj/argo-cd/v3/util/dex"
)

// OracleTransport replaces the network and the wait after logins.
func (mgr *SessionManager) OracleTransport(transport http.RoundTripper, sleep func(time.Duration)) {
	if toDex, ok := mgr.client.Transport.(dex.DexRewriteURLRoundTripper); ok {
		toDex.T = transport
		transport = toDex
	}
	mgr.client = &http.Client{Transport: transport}
	mgr.sleep = sleep
}
