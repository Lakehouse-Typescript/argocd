//go:build !ignore

package oidc

import "net/http"

// OracleTransport replaces the network.
func (a *ClientApp) OracleTransport(transport http.RoundTripper) {
	a.client = &http.Client{Transport: transport}
	a.provider = NewOIDCProvider(a.issuerURL, a.client)
}
