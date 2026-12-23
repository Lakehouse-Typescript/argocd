package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"google.golang.org/grpc/metadata"
	"k8s.io/client-go/tools/cache"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	listers "github.com/argoproj/argo-cd/v3/pkg/client/listers/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/server"
	argocache "github.com/argoproj/argo-cd/v3/util/cache"
	"github.com/argoproj/argo-cd/v3/util/crypto"
	"github.com/argoproj/argo-cd/v3/util/dex"
	"github.com/argoproj/argo-cd/v3/util/oidc"
	"github.com/argoproj/argo-cd/v3/util/session"
	"github.com/argoproj/argo-cd/v3/util/settings"
)

// scriptedAnswer is an answer of the provider. The last one for a request is used again and again.
type scriptedAnswer struct {
	Status  int
	Headers map[string]string
	Body    string
}

type sentRequest struct {
	Method, URL, Authorization, ContentType, Body string
}

type script struct {
	lock    sync.Mutex
	answers map[string][]scriptedAnswer
	sent    []sentRequest
}

func (s *script) RoundTrip(r *http.Request) (*http.Response, error) {
	s.lock.Lock()
	defer s.lock.Unlock()
	body := []byte{}
	if r.Body != nil {
		body, _ = io.ReadAll(r.Body)
	}
	target := r.URL.String()
	s.sent = append(s.sent, sentRequest{r.Method, target, r.Header.Get("Authorization"), r.Header.Get("Content-Type"), string(body)})
	key := r.Method + " " + target
	answer := scriptedAnswer{Status: 404, Body: "not found\n"}
	if list := s.answers[key]; len(list) > 0 {
		answer = list[0]
		if len(list) > 1 {
			s.answers[key] = list[1:]
		}
	}
	rec := httptest.NewRecorder()
	for k, v := range answer.Headers {
		rec.Header().Set(k, v)
	}
	rec.WriteHeader(answer.Status)
	rec.WriteString(answer.Body)
	res := rec.Result()
	res.Request = r
	return res, nil
}

type storedValue struct {
	Value string
	TTLMs int64
}

// recordingCache is a cache like Redis that also tells what was written.
type recordingCache struct {
	lock    sync.Mutex
	values  map[string][]byte
	written map[string]*storedValue
}

func (c *recordingCache) Set(item *argocache.Item) error {
	c.lock.Lock()
	defer c.lock.Unlock()
	raw, err := json.Marshal(item.Object)
	if err != nil {
		return err
	}
	ttl := item.CacheActionOpts.Expiration
	if ttl < 0 {
		return nil
	}
	c.values[item.Key] = raw
	c.written[item.Key] = &storedValue{string(raw), ttl.Milliseconds()}
	return nil
}

func (c *recordingCache) Get(key string, obj any) error {
	c.lock.Lock()
	defer c.lock.Unlock()
	raw, ok := c.values[key]
	if !ok {
		return argocache.ErrCacheMiss
	}
	return json.Unmarshal(raw, obj)
}

func (c *recordingCache) Delete(key string) error {
	c.lock.Lock()
	defer c.lock.Unlock()
	delete(c.values, key)
	c.written[key] = nil
	return nil
}

func (c *recordingCache) Rename(string, string, time.Duration) error { panic("not used") }
func (c *recordingCache) OnUpdated(context.Context, string, func() error) error {
	panic("not used")
}
func (c *recordingCache) NotifyUpdated(string) error { panic("not used") }

type memoryStorage struct {
	attempts map[string]session.LoginAttempts
	revoked  map[string]bool
	lock     sync.RWMutex
}

func (m *memoryStorage) Init(context.Context) {}
func (m *memoryStorage) GetLoginAttempts() map[string]session.LoginAttempts {
	return m.attempts
}
func (m *memoryStorage) SetLoginAttempts(a map[string]session.LoginAttempts) error {
	m.attempts = a
	return nil
}
func (m *memoryStorage) RevokeToken(_ context.Context, id string, _ time.Duration) error {
	m.revoked[id] = true
	return nil
}
func (m *memoryStorage) IsTokenRevoked(id string) bool { return m.revoked[id] }
func (m *memoryStorage) GetLockObject() *sync.RWMutex  { return &m.lock }

type authStep struct {
	Op string
	// login, callback
	Method, Host, Target, Body string
	Headers                    map[string]string
	// groups, refresh
	Claims map[string]any
	// verify, authenticate
	Token         *string
	Authorization []string
	Cookie        string
	// password, create, revoke
	Username, Password, Subject, ID string
	Seconds                         int64
	// cache
	Key, Value string
}

type authParams struct {
	World    world
	Projects []v1alpha1.AppProject
	HTTP     map[string][]scriptedAnswer
	Dex      *struct {
		Address string
		TLS     bool
	}
	BaseHRef string
	Steps    []authStep
}

type authAnswer struct {
	Status   int                     `json:",omitempty"`
	Headers  http.Header             `json:",omitempty"`
	Body     string                  `json:",omitempty"`
	Error    string                  `json:",omitempty"`
	Claims   any                     `json:",omitempty"`
	Token    string                  `json:",omitempty"`
	Requests []sentRequest           `json:",omitempty"`
	Cache    map[string]*storedValue `json:",omitempty"`
	Now      int64
	SleepMs  int64 `json:",omitempty"`
}

type authWorld struct {
	settingsMgr *settings.SettingsManager
	settings    *settings.ArgoCDSettings
	sessions    *session.SessionManager
	sso         *oidc.ClientApp
	script      *script
	cache       *recordingCache
	key         []byte
	slept       time.Duration
	provider    oidc.Provider
	// Replacements for the placeholders of later steps.
	state, stateCookie, token string
}

func openAuth(p authParams) (*authWorld, func(), error) {
	mgr, _, stop := p.World.open()
	current, err := mgr.GetSettings()
	if err != nil {
		return nil, stop, err
	}
	indexer := cache.NewIndexer(cache.MetaNamespaceKeyFunc, cache.Indexers{cache.NamespaceIndex: cache.MetaNamespaceIndexFunc})
	for i := range p.Projects {
		p.Projects[i].Namespace = "argocd"
		if err := indexer.Add(&p.Projects[i]); err != nil {
			panic(err)
		}
	}
	w := &authWorld{
		settingsMgr: mgr,
		settings:    current,
		script:      &script{answers: p.HTTP},
		cache:       &recordingCache{values: map[string][]byte{}, written: map[string]*storedValue{}},
	}
	w.key, err = current.GetServerEncryptionKey()
	if err != nil {
		return nil, stop, err
	}
	address := ""
	var tlsConfig *dex.DexTLSConfig
	if p.Dex != nil {
		address = p.Dex.Address
		tlsConfig = &dex.DexTLSConfig{DisableTLS: !p.Dex.TLS}
	}
	projects := listers.NewAppProjectLister(indexer).AppProjects("argocd")
	storage := &memoryStorage{attempts: map[string]session.LoginAttempts{}, revoked: map[string]bool{}}
	w.sessions = session.NewSessionManager(mgr, projects, address, tlsConfig, storage)
	w.sessions.OracleTransport(w.script, func(d time.Duration) { w.slept += d })
	if current.IsSSOConfigured() {
		w.sso, err = oidc.NewClientApp(current, address, tlsConfig, p.BaseHRef, w.cache)
		if err != nil {
			return nil, stop, err
		}
		var transport http.RoundTripper = w.script
		if current.DexConfig != "" && current.OIDCConfigRAW == "" {
			transport = dex.NewDexRewriteURLRoundTripper(dex.DexServerAddressWithProtocol(address, tlsConfig), transport)
		}
		w.sso.OracleTransport(transport)
	}
	return w, stop, nil
}

func (w *authWorld) fill(text string) string {
	return strings.NewReplacer("{state}", w.state, "{stateCookie}", w.stateCookie, "{token}", w.token).Replace(text)
}

func (w *authWorld) request(s authStep) *http.Request {
	r := httptest.NewRequest(s.Method, w.fill(s.Target), bytes.NewReader([]byte(w.fill(s.Body))))
	r.Host = s.Host
	for k, v := range s.Headers {
		r.Header.Set(k, w.fill(v))
	}
	return r
}

func (w *authWorld) step(s authStep) (res authAnswer) {
	w.script.sent = nil
	w.cache.written = map[string]*storedValue{}
	w.slept = 0
	defer func() {
		res.Requests = w.script.sent
		res.Cache = w.cache.written
		res.Now = time.Now().UnixMilli()
		res.SleepMs = w.slept.Milliseconds()
	}()
	check := func(claims jwt.Claims, token string, err error) {
		if claims != nil {
			res.Claims = claims
		}
		res.Token = token
		if err != nil {
			res.Error = err.Error()
		}
	}
	ctx := context.Background()
	switch s.Op {
	case "login", "callback":
		rec := httptest.NewRecorder()
		if s.Op == "login" {
			w.sso.HandleLogin(rec, w.request(s))
		} else {
			w.sso.HandleCallback(rec, w.request(s))
		}
		res.Status, res.Headers, res.Body = rec.Code, rec.Header(), rec.Body.String()
		if s.Op == "login" {
			if u, err := url.Parse(rec.Header().Get("Location")); err == nil {
				w.state = u.Query().Get("state")
			}
			for _, c := range rec.Result().Cookies() {
				w.stateCookie = c.Value
			}
		}
	case "groups":
		claims, err := w.sso.SetGroupsClaimFromEndpoint(ctx, jwt.MapClaims(s.Claims), session.SessionManagerClaimsIssuer)
		check(claims, "", err)
	case "refresh":
		token, err := w.sso.CheckAndRefreshToken(ctx, jwt.MapClaims(s.Claims), w.settings.RefreshTokenThreshold())
		check(nil, token, err)
	case "verify":
		check(w.sessions.VerifyToken(ctx, w.fill(*s.Token)))
	case "check":
		if w.provider == nil {
			w.provider = oidc.NewOIDCProvider(w.settings.IssuerURL(), &http.Client{Transport: w.script})
		}
		token, err := w.provider.Verify(ctx, w.fill(*s.Token), w.settings)
		if err != nil {
			res.Error = err.Error()
			break
		}
		var claims map[string]any
		if err := token.Claims(&claims); err != nil {
			panic(err)
		}
		res.Claims = claims
		res.Token = token.AccessTokenHash
	case "authenticate":
		md := metadata.MD{}
		if s.Token != nil {
			md["token"] = []string{w.fill(*s.Token)}
		}
		for _, a := range s.Authorization {
			md["authorization"] = append(md["authorization"], w.fill(a))
		}
		if s.Cookie != "" {
			md["grpcgateway-cookie"] = []string{w.fill(s.Cookie)}
		}
		check(server.OracleClaims(metadata.NewIncomingContext(ctx, md), w.settings, w.settingsMgr, w.sessions, w.sso))
	case "password":
		check(nil, "", w.sessions.VerifyUsernamePassword(s.Username, s.Password))
	case "create":
		token, err := w.sessions.Create(s.Subject, s.Seconds, s.ID)
		w.token = token
		check(nil, token, err)
	case "revoke":
		check(nil, "", w.sessions.RevokeToken(ctx, s.ID, time.Hour))
	case "cache":
		encrypted, err := crypto.Encrypt([]byte(s.Value), w.key)
		if err != nil {
			panic(err)
		}
		w.cache.values[s.Key], _ = json.Marshal(encrypted)
	default:
		panic("no step " + s.Op)
	}
	return res
}

func init() {
	handlers["auth"] = func(p json.RawMessage) (any, error) {
		a := args[authParams](p)
		w, stop, err := openAuth(a)
		defer stop()
		if err != nil {
			return nil, err
		}
		res := []authAnswer{}
		for _, s := range a.Steps {
			// go-oidc hands out fetched keys a moment before it forgets the request for them.
			time.Sleep(500 * time.Microsecond)
			res = append(res, func() (answer authAnswer) {
				defer func() {
					if e := recover(); e != nil {
						answer.Error = "PANIC"
					}
				}()
				return w.step(s)
			}())
		}
		return res, nil
	}
	handlers["dexConfig"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			World      world
			DisableTLS bool
		}](p)
		mgr, _, stop := a.World.open()
		defer stop()
		current, err := mgr.GetSettings()
		if err != nil {
			return nil, err
		}
		text, err := dex.GenerateDexConfigYAML(current, a.DisableTLS)
		return string(text), err
	}
	handlers["crypt"] = func(p json.RawMessage) (any, error) {
		a := args[struct{ Key, Encrypted, Plain string }](p)
		key, _ := base64.StdEncoding.DecodeString(a.Key)
		encrypted, _ := base64.StdEncoding.DecodeString(a.Encrypted)
		plain, err := crypto.Decrypt(encrypted, key)
		if err != nil {
			return nil, err
		}
		again, err := crypto.Encrypt([]byte(a.Plain), key)
		return map[string]any{"plain": string(plain), "encrypted": again}, err
	}
}
