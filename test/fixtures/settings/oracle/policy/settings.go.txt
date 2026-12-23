package main

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

type world struct {
	Data    map[string]string            // argocd-cm
	Secret  map[string]string            // argocd-secret
	Secrets map[string]map[string]string // others with the label
	Others  map[string]struct {          // by name
		Labels      map[string]string
		Annotations map[string]string
		Data        map[string]string
	}
	ConfigMaps map[string]map[string]string
}

func bytesOf(data map[string]string) map[string][]byte {
	res := map[string][]byte{}
	for k, v := range data {
		res[k] = []byte(v)
	}
	return res
}

var partOf = map[string]string{"app.kubernetes.io/part-of": "argocd"}

func (w world) open() (*settings.SettingsManager, *fake.Clientset, func()) {
	client := fake.NewClientset()
	meta := func(name string, labels map[string]string) metav1.ObjectMeta {
		return metav1.ObjectMeta{Name: name, Namespace: "argocd", Labels: labels}
	}
	ctx, cancel := context.WithCancel(context.Background())
	create := func(s *corev1.Secret) {
		if _, err := client.CoreV1().Secrets("argocd").Create(ctx, s, metav1.CreateOptions{}); err != nil {
			panic(err)
		}
	}
	createMap := func(cm *corev1.ConfigMap) {
		if _, err := client.CoreV1().ConfigMaps("argocd").Create(ctx, cm, metav1.CreateOptions{}); err != nil {
			panic(err)
		}
	}
	createMap(&corev1.ConfigMap{ObjectMeta: meta("argocd-cm", partOf), Data: w.Data})
	for name, data := range w.ConfigMaps {
		createMap(&corev1.ConfigMap{ObjectMeta: meta(name, partOf), Data: data})
	}
	create(&corev1.Secret{ObjectMeta: meta("argocd-secret", partOf), Data: bytesOf(w.Secret)})
	for name, data := range w.Secrets {
		create(&corev1.Secret{ObjectMeta: meta(name, partOf), Data: bytesOf(data)})
	}
	for name, o := range w.Others {
		m := meta(name, o.Labels)
		m.Annotations = o.Annotations
		create(&corev1.Secret{ObjectMeta: m, Data: bytesOf(o.Data)})
	}
	// Now and then the fake client starts its watch without some objects that are there already.
	for {
		mgr := settings.NewSettingsManager(ctx, client, "argocd")
		if w.isComplete(mgr) {
			return mgr, client, cancel
		}
	}
}

func (w world) isComplete(mgr *settings.SettingsManager) bool {
	for _, name := range append(slices.Collect(maps.Keys(w.ConfigMaps)), "argocd-cm") {
		if _, err := mgr.GetConfigMapByName(name); err != nil {
			return false
		}
	}
	secrets, err := mgr.GetSecretsInformer()
	if err != nil {
		return false
	}
	clusters, err := mgr.GetClusterInformer()
	if err != nil {
		return false
	}
	known := len(secrets.GetIndexer().ListKeys()) + len(clusters.GetIndexer().ListKeys())
	return known == len(w.Secrets)+len(w.Others)+1
}

type answers map[string]any

func (a answers) add(name string, v any, err error) {
	if err != nil {
		a[name] = map[string]any{"error": err.Error()}
	} else {
		a[name] = v
	}
}

// parts of overrides without the YAML form of their JSON
func plainOverrides(overrides map[string]v1alpha1.ResourceOverride) map[string]any {
	res := map[string]any{}
	for k, v := range overrides {
		res[k] = map[string]any{
			"HealthLua": v.HealthLua, "UseOpenLibs": v.UseOpenLibs, "Actions": v.Actions,
			"IgnoreDifferences": v.IgnoreDifferences, "IgnoreResourceUpdates": v.IgnoreResourceUpdates,
			"KnownTypeFields": v.KnownTypeFields,
		}
	}
	return res
}

func init() {
	handlers["settings"] = func(p json.RawMessage) (any, error) {
		w := args[world](p)
		mgr, _, stop := w.open()
		defer stop()
		res := answers{}
		overrides, err := mgr.GetResourceOverrides()
		res.add("resourceOverrides", plainOverrides(overrides), err)
		overrides, err = mgr.GetIgnoreResourceUpdatesOverrides()
		res.add("ignoreResourceUpdatesOverrides", plainOverrides(overrides), err)
		compare, err := mgr.GetResourceCompareOptions()
		res.add("resourceCompareOptions", compare, err)
		kustomize, err := mgr.GetKustomizeSettings()
		res.add("kustomizeSettings", kustomize, err)
		helm, err := mgr.GetHelmSettings()
		res.add("helmSettings", helm, err)
		filter, err := mgr.GetResourcesFilter()
		res.add("resourcesFilter", filter, err)
		text := func(name string, get func() (string, error)) {
			v, err := get()
			res.add(name, v, err)
		}
		flag := func(name string, get func() (bool, error)) {
			v, err := get()
			res.add(name, v, err)
		}
		text("appInstanceLabelKey", mgr.GetAppInstanceLabelKey)
		text("trackingMethod", mgr.GetTrackingMethod)
		text("installationId", mgr.GetInstallationID)
		text("passwordPattern", mgr.GetPasswordPattern)
		text("manifestStorage", mgr.GetManifestStorage)
		text("manifestCompression", mgr.GetManifestCompression)
		text("sourceHydratorCommitMessageTemplate", mgr.GetSourceHydratorCommitMessageTemplate)
		text("hydratorReadmeTemplate", mgr.GetHydratorReadmeTemplate)
		text("commitAuthorName", mgr.GetCommitAuthorName)
		text("commitAuthorEmail", mgr.GetCommitAuthorEmail)
		flag("applicationFineGrainedRbacInheritanceDisabled", mgr.ApplicationFineGrainedRBACInheritanceDisabled)
		flag("serverRbacRollbackEnforceEnable", mgr.GetServerRBACRollbackEnforceEnable)
		flag("ignoreResourceUpdatesEnabled", mgr.GetIsIgnoreResourceUpdatesEnabled)
		flag("manifestCompressionEnabled", mgr.GetIsManifestCompressionEnabled)
		flag("requireOverridePrivilegeForRevisionSync", mgr.RequireOverridePrivilegeForRevisionSync)
		flag("impersonationEnabled", mgr.IsImpersonationEnabled)
		flag("impersonationEnforced", mgr.IsImpersonationEnforced)
		flag("inClusterEnabled", mgr.IsInClusterEnabled)
		logs, err := mgr.GetMaxPodLogsToRender()
		res.add("maxPodLogsToRender", logs, err)
		links, err := mgr.GetDeepLinks(settings.ApplicationDeepLinks)
		res.add("deepLinks", links, err)
		types, err := mgr.GetEnabledSourceTypes()
		res.add("enabledSourceTypes", types, err)
		analytics, err := mgr.GetGoogleAnalytics()
		res.add("googleAnalytics", analytics, err)
		help, err := mgr.GetHelp()
		res.add("help", help, err)
		projects, err := mgr.GetGlobalProjectsSettings()
		res.add("globalProjectsSettings", projects, err)
		labels, err := mgr.GetResourceCustomLabels()
		res.add("resourceCustomLabels", labels, err)
		rbac, err := mgr.RespectRBAC()
		res.add("respectRbac", rbac, err)
		res["includeEventLabelKeys"] = mgr.GetIncludeEventLabelKeys()
		res["excludeEventLabelKeys"] = mgr.GetExcludeEventLabelKeys()
		res["sensitiveAnnotations"] = mgr.GetSensitiveAnnotations()
		res["allowedNodeLabels"] = mgr.GetAllowedNodeLabels()
		res["maxWebhookPayloadSize"] = mgr.GetMaxWebhookPayloadSize()
		res["webhookRefreshJitter"] = mgr.GetWebhookRefreshJitter() / time.Millisecond
		res["webhookRefreshJitterThreshold"] = mgr.GetWebhookRefreshJitterThreshold()
		accounts, err := mgr.GetAccounts()
		res.add("accounts", accounts, err)
		return res, nil
	}
	handlers["argoSettings"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			world
			Requests [][2]string // host, path
		}](p)
		mgr, _, stop := a.open()
		defer stop()
		res := answers{}
		s, err := mgr.GetSettings()
		res.add("settings", s, err)
		if s == nil {
			return res, nil
		}
		res["oidcConfig"] = s.OIDCConfig()
		res["isSsoConfigured"] = s.IsSSOConfigured()
		res["isDexConfigured"] = s.IsDexConfigured()
		res["webhooks"] = []string{
			s.GetWebhookGitHubSecret(), s.GetWebhookDockerHubSecret(), s.GetWebhookGitLabSecret(), s.GetWebhookBitbucketUUID(),
			s.GetWebhookBitbucketServerSecret(), s.GetWebhookGogsSecret(), s.GetWebhookHarborSecret(),
			s.GetWebhookAzureDevOpsUsername(), s.GetWebhookAzureDevOpsPassword(),
		}
		res["userInfoBaseUrl"] = s.UserInfoBaseURL()
		res["issuerUrl"] = s.IssuerURL()
		res["userInfoGroupsEnabled"] = s.UserInfoGroupsEnabled()
		res["userInfoPath"] = s.UserInfoPath()
		res["userInfoCacheExpiration"] = s.UserInfoCacheExpiration() / time.Millisecond
		res["refreshTokenThreshold"] = s.RefreshTokenThreshold() / time.Millisecond
		res["oauth2ClientId"] = s.OAuth2ClientID()
		res["oauth2AllowedAudiences"] = s.OAuth2AllowedAudiences()
		res["skipAudienceCheckWhenTokenHasNoAudience"] = s.SkipAudienceCheckWhenTokenHasNoAudience()
		res["oauth2ClientSecret"] = s.OAuth2ClientSecret()
		res["oauth2UsePkce"] = s.OAuth2UsePKCE()
		res["useAzureWorkloadIdentity"] = s.UseAzureWorkloadIdentity()
		res["azureUserGroupOverageClaimEnabled"] = s.AzureUserGroupOverageClaimEnabled()
		res["azureGraphApiEndpoint"] = s.AzureGraphAPIEndpoint()
		res["azureUserGroupOverageClaimCacheExpiration"] = s.AzureUserGroupOverageClaimCacheExpiration() / time.Millisecond
		tls := s.OIDCTLSConfig()
		if tls != nil {
			res["oidcTls"] = map[string]any{"insecure": tls.InsecureSkipVerify, "hasRoots": tls.RootCAs != nil}
		}
		redirect, err := s.RedirectURL()
		res.add("redirectUrl", redirect, err)
		more, err := s.RedirectAdditionalURLs()
		res.add("redirectAdditionalUrls", more, err)
		dex, err := s.DexRedirectURL()
		res.add("dexRedirectUrl", dex, err)
		res["dexOAuth2ClientSecret"] = s.DexOAuth2ClientSecret()
		if key, err := s.GetServerEncryptionKey(); err == nil {
			res["serverEncryptionKey"] = key
		}
		forRequests := []any{}
		for _, r := range a.Requests {
			u, err := url.Parse("http://x" + r[1])
			if err != nil {
				panic(err)
			}
			one := answers{}
			v, err := s.RedirectURLForRequest(&http.Request{Host: r[0], URL: u})
			one.add("redirect", v, err)
			v, err = s.ArgoURLForRequest(&http.Request{Host: r[0], URL: u})
			one.add("url", v, err)
			forRequests = append(forRequests, one)
		}
		res["requests"] = forRequests
		return res, nil
	}
	handlers["oidcConfig"] = func(p json.RawMessage) (any, error) {
		return nil, settings.ValidateOIDCConfig(args[string](p))
	}
	handlers["filter"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			world
			Targets [][3]string
		}](p)
		mgr, _, stop := a.open()
		defer stop()
		f, err := mgr.GetResourcesFilter()
		if err != nil {
			return nil, err
		}
		res := []any{}
		for _, t := range a.Targets {
			res = append(res, []any{f.IsExcludedResource(t[0], t[1], t[2]), f.GetLabelSelector(t[0], t[1], t[2])})
		}
		return res, nil
	}
}
