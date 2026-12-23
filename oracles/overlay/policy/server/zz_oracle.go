//go:build !ignore

package server

import (
	"context"

	"github.com/golang-jwt/jwt/v5"

	"github.com/argoproj/argo-cd/v3/util/oidc"
	"github.com/argoproj/argo-cd/v3/util/session"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

// OracleClaims is the unexported getClaims of a server with only what that needs.
func OracleClaims(ctx context.Context, current *settings.ArgoCDSettings, mgr *settings.SettingsManager, sessions *session.SessionManager, sso *oidc.ClientApp) (jwt.Claims, string, error) {
	server := &ArgoCDServer{settings: current, settingsMgr: mgr, sessionMgr: sessions, ssoClientApp: sso}
	return server.getClaims(ctx)
}
