// The original's HTTP handlers in front of a gRPC server that answers every method with what the question says.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	_ "unsafe" // for go:linkname

	golangproto "github.com/golang/protobuf/proto" //nolint:staticcheck
	"github.com/grpc-ecosystem/grpc-gateway/runtime"
	"google.golang.org/genproto/googleapis/rpc/status"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/reflection"
	grpcstatus "google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/anypb"

	accountpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/account"
	applicationpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/application"
	applicationsetpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/applicationset"
	certificatepkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/certificate"
	clusterpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/cluster"
	gpgkeypkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/gpgkey"
	notificationpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/notification"
	projectpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/project"
	repocredspkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/repocreds"
	repositorypkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/repository"
	sessionpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/session"
	settingspkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/settings"
	versionpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/version"
	"github.com/argoproj/argo-cd/v3/server"
	grpc_util "github.com/argoproj/argo-cd/v3/util/grpc"
)

//go:linkname compressHandler github.com/argoproj/argo-cd/v3/server.compressHandler
func compressHandler(handler http.Handler) http.Handler

//go:linkname enforceContentTypes github.com/argoproj/argo-cd/v3/server.enforceContentTypes
func enforceContentTypes(handler http.Handler, types []string) http.Handler

//go:linkname withNoCacheHeaders github.com/argoproj/argo-cd/v3/server.withNoCacheHeaders
func withNoCacheHeaders(handler http.Handler) http.Handler

//go:linkname withRootPath github.com/argoproj/argo-cd/v3/server.withRootPath
func withRootPath(handler http.Handler, a *server.ArgoCDServer) http.Handler

//go:linkname newRedirectServer github.com/argoproj/argo-cd/v3/server.newRedirectServer
func newRedirectServer(port int, rootPath string) *http.Server

//go:linkname translateGrpcCookieHeader github.com/argoproj/argo-cd/v3/server.(*ArgoCDServer).translateGrpcCookieHeader
func translateGrpcCookieHeader(s *server.ArgoCDServer, ctx context.Context, w http.ResponseWriter, resp golangproto.Message) error

//go:linkname bug21955WorkaroundInterceptor github.com/argoproj/argo-cd/v3/server.bug21955WorkaroundInterceptor
func bug21955WorkaroundInterceptor(ctx context.Context, req any, _ *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (any, error)

// Has the layout of the type with this name in the server package.
type bug21955Workaround struct{ handler http.Handler }

//go:linkname serveWorkaround github.com/argoproj/argo-cd/v3/server.(*bug21955Workaround).ServeHTTP
func serveWorkaround(bf *bug21955Workaround, w http.ResponseWriter, r *http.Request)

func (bf *bug21955Workaround) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	serveWorkaround(bf, w, r)
}

type rawCodec struct{}

func (rawCodec) Marshal(v any) ([]byte, error) { return *v.(*[]byte), nil }
func (rawCodec) Unmarshal(data []byte, v any) error {
	*v.(*[]byte) = append([]byte(nil), data...)
	return nil
}
func (rawCodec) Name() string { return "proto" }

type detail struct {
	TypeURL string `json:"typeUrl"`
	Value   string `json:"value"`
}

// What the service answers.
type reply struct {
	Messages []string          `json:"messages"`
	Code     int32             `json:"code"`
	Message  string            `json:"message"`
	Details  []detail          `json:"details"`
	Headers  map[string]string `json:"headers"`
}

type restQuestion struct {
	Request  string `json:"request"` // the whole HTTP request
	Gzip     bool   `json:"gzip"`
	RootPath string `json:"rootPath"`
	Secure   bool   `json:"secure"`
	Redirect bool   `json:"redirect"`
	Reply    reply  `json:"reply"`
}

type received struct {
	Path     string              `json:"path"`
	Messages []string            `json:"messages"`
	Metadata map[string][]string `json:"metadata"`
}

type restAnswer struct {
	Status  int         `json:"status"`
	Headers [][2]string `json:"headers"`
	Body    string      `json:"body"`
	Call    *received   `json:"call,omitempty"`
}

// The gRPC server for one question and the connection of the gateway to it.
type stub struct {
	server *grpc.Server
	conn   *grpc.ClientConn
	reply  reply
	mutex  sync.Mutex
	call   *received
}

func (s *stub) close() {
	_ = s.conn.Close()
	s.server.Stop()
}

func (s *stub) handle(_ any, stream grpc.ServerStream) error {
	path, _ := grpc.MethodFromServerStream(stream)
	md, _ := metadata.FromIncomingContext(stream.Context())
	call := received{Path: path, Messages: []string{}, Metadata: md}
	defer func() {
		s.mutex.Lock()
		defer s.mutex.Unlock()
		s.call = &call
	}()
	for {
		var message []byte
		err := stream.RecvMsg(&message)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		call.Messages = append(call.Messages, b64(message))
	}
	if len(s.reply.Headers) > 0 {
		_ = stream.SetHeader(metadata.New(s.reply.Headers))
	}
	for _, text := range s.reply.Messages {
		message := unb64(text)
		if err := stream.SendMsg(&message); err != nil {
			return err
		}
	}
	if s.reply.Code == 0 {
		return nil
	}
	proto := &status.Status{Code: s.reply.Code, Message: s.reply.Message}
	for _, d := range s.reply.Details {
		proto.Details = append(proto.Details, &anypb.Any{TypeUrl: d.TypeURL, Value: unb64(d.Value)})
	}
	return grpcstatus.ErrorProto(proto)
}

func newStub(r reply) *stub {
	s := &stub{reply: r}
	s.server = grpc.NewServer(grpc.ForceServerCodec(rawCodec{}), grpc.UnknownServiceHandler(s.handle)) //nolint:staticcheck
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	go func() { _ = s.server.Serve(listener) }()
	s.conn, err = grpc.NewClient(listener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		panic(err)
	}
	return s
}

func (q restQuestion) handler(s *stub) http.Handler {
	argo := &server.ArgoCDServer{ArgoCDServerOpts: server.ArgoCDServerOpts{RootPath: q.RootPath, BaseHRef: "/" + strings.Trim(q.RootPath, "/"), Insecure: !q.Secure}}
	var inner http.Handler
	if q.Redirect {
		inner = newRedirectServer(8080, q.RootPath).Handler
	} else {
		gwmux := runtime.NewServeMux(
			runtime.WithMarshalerOption(runtime.MIMEWildcard, new(grpc_util.JSONMarshaler)),
			runtime.WithForwardResponseOption(func(ctx context.Context, w http.ResponseWriter, resp golangproto.Message) error {
				return translateGrpcCookieHeader(argo, ctx, w, resp)
			}))
		for _, register := range []func(context.Context, *runtime.ServeMux, *grpc.ClientConn) error{
			versionpkg.RegisterVersionServiceHandler, clusterpkg.RegisterClusterServiceHandler,
			applicationpkg.RegisterApplicationServiceHandler, applicationsetpkg.RegisterApplicationSetServiceHandler,
			notificationpkg.RegisterNotificationServiceHandler, repositorypkg.RegisterRepositoryServiceHandler,
			repocredspkg.RegisterRepoCredsServiceHandler, sessionpkg.RegisterSessionServiceHandler,
			settingspkg.RegisterSettingsServiceHandler, projectpkg.RegisterProjectServiceHandler,
			accountpkg.RegisterAccountServiceHandler, certificatepkg.RegisterCertificateServiceHandler,
			gpgkeypkg.RegisterGPGKeyServiceHandler,
		} {
			if err := register(context.Background(), gwmux, s.conn); err != nil {
				panic(err)
			}
		}
		var handler http.Handler = gwmux
		if q.Gzip {
			handler = compressHandler(handler)
		}
		mux := http.NewServeMux()
		mux.Handle("/api/", withNoCacheHeaders(enforceContentTypes(handler, []string{"application/json"})))
		for _, name := range []string{"/api/webhook", "/terminal", "/extensions/", "/"} {
			mux.HandleFunc(name, func(w http.ResponseWriter, r *http.Request) {
				fmt.Fprintf(w, "%s got %s", name, r.URL.Path)
			})
		}
		inner = mux
	}
	if q.RootPath != "" {
		inner = withRootPath(inner, argo)
	}
	return &bug21955Workaround{inner}
}

func answerRest(raw json.RawMessage) (any, error) {
	var q restQuestion
	if err := json.Unmarshal(raw, &q); err != nil {
		return nil, err
	}
	s := newStub(q.Reply)
	defer s.close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	httpS := &http.Server{Handler: q.handler(s)} //nolint:gosec
	go func() { _ = httpS.Serve(listener) }()
	defer httpS.Close()
	conn, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if _, err := io.WriteString(conn, q.Request); err != nil {
		return nil, err
	}
	method, _, _ := strings.Cut(q.Request, " ")
	response, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
	if err != nil {
		return nil, err
	}
	body, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, err
	}
	headers := [][2]string{}
	for name, values := range response.Header {
		for _, value := range values {
			headers = append(headers, [2]string{strings.ToLower(name), value})
		}
	}
	s.server.GracefulStop() // waits for the handler
	sort.SliceStable(headers, func(i, j int) bool { return headers[i][0] < headers[j][0] })
	return restAnswer{Status: response.StatusCode, Headers: headers, Body: b64(body), Call: s.call}, nil
}

// What the interceptor for escaped URLs makes of a request.
func answerWorkaround(q question) (any, error) {
	v := newMessage(q.Type)
	if err := fromWire(unb64(q.Data), v); err != nil {
		return nil, err
	}
	_, err := bug21955WorkaroundInterceptor(context.Background(), v, nil, func(context.Context, any) (any, error) { return nil, nil })
	if err != nil {
		return nil, grpcstatus.Error(codes.Unknown, err.Error())
	}
	data, err := toWire(v)
	return b64(data), err
}

// Asks a server like that of the original for its services.
func answerReflection(raw json.RawMessage) (any, error) {
	var q struct {
		Version  string   `json:"version"`
		Requests []string `json:"requests"`
	}
	if err := json.Unmarshal(raw, &q); err != nil {
		return nil, err
	}
	s := grpc.NewServer()
	defer s.Stop()
	healthpb.RegisterHealthServer(s, health.NewServer())
	versionpkg.RegisterVersionServiceServer(s, &versionpkg.UnimplementedVersionServiceServer{})
	reflection.Register(s)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	go func() { _ = s.Serve(listener) }()
	conn, err := grpc.NewClient(listener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	path := "/grpc.reflection." + q.Version + ".ServerReflection/ServerReflectionInfo"
	desc := &grpc.StreamDesc{ClientStreams: true, ServerStreams: true}
	stream, err := conn.NewStream(context.Background(), desc, path, grpc.ForceCodec(rawCodec{}))
	if err != nil {
		return nil, err
	}
	for _, text := range q.Requests {
		request := unb64(text)
		if err := stream.SendMsg(&request); err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
	}
	_ = stream.CloseSend()
	messages := []string{}
	for {
		var message []byte
		err := stream.RecvMsg(&message)
		if err != nil {
			st, _ := grpcstatus.FromError(err)
			code := st.Code()
			if errors.Is(err, io.EOF) {
				code = 0
			}
			return map[string]any{"messages": messages, "code": code}, nil
		}
		messages = append(messages, b64(message))
	}
}
