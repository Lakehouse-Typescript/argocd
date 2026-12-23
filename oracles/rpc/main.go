// Generates the wire schema of Argo CD's gRPC services from the Go code that protoc generated from the .proto files:
// assets/rpc-schema.json (messages, services, REST routes), assets/rpc-descriptors.json (for server reflection),
// src/rpc/messages.ts and src/rpc/services.ts (TypeScript types).
//
// The Go structs are the source rather than the .proto files, because only they have the JSON names, `omitempty` and
// the custom marshallers that the REST API uses.
//
//	oracle-rpc <argo-cd> <argocd-typescript>
package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"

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

	cmppkg "github.com/argoproj/argo-cd/v3/cmpserver/apiclient"
	commitpkg "github.com/argoproj/argo-cd/v3/commitserver/apiclient"
	repopkg "github.com/argoproj/argo-cd/v3/reposerver/apiclient"

	gogoproto "github.com/gogo/protobuf/proto"
	golangproto "github.com/golang/protobuf/proto" //nolint:staticcheck
	annotations "google.golang.org/genproto/googleapis/api/annotations"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	reflectionpb "google.golang.org/grpc/reflection/grpc_reflection_v1"
	reflectionalphapb "google.golang.org/grpc/reflection/grpc_reflection_v1alpha"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
)

type service struct {
	iface reflect.Type
	file  string
	name  string
}

func iface[T any]() reflect.Type { return reflect.TypeOf((*T)(nil)).Elem() }

// In the order in which the API server registers its REST handlers: the first matching route wins.
var services = []service{
	{iface[versionpkg.VersionServiceServer](), "server/version/version.proto", "VersionService"},
	{iface[clusterpkg.ClusterServiceServer](), "server/cluster/cluster.proto", "ClusterService"},
	{iface[applicationpkg.ApplicationServiceServer](), "server/application/application.proto", "ApplicationService"},
	{iface[applicationsetpkg.ApplicationSetServiceServer](), "server/applicationset/applicationset.proto", "ApplicationSetService"},
	{iface[notificationpkg.NotificationServiceServer](), "server/notification/notification.proto", "NotificationService"},
	{iface[repositorypkg.RepositoryServiceServer](), "server/repository/repository.proto", "RepositoryService"},
	{iface[repocredspkg.RepoCredsServiceServer](), "server/repocreds/repocreds.proto", "RepoCredsService"},
	{iface[sessionpkg.SessionServiceServer](), "server/session/session.proto", "SessionService"},
	{iface[settingspkg.SettingsServiceServer](), "server/settings/settings.proto", "SettingsService"},
	{iface[projectpkg.ProjectServiceServer](), "server/project/project.proto", "ProjectService"},
	{iface[accountpkg.AccountServiceServer](), "server/account/account.proto", "AccountService"},
	{iface[certificatepkg.CertificateServiceServer](), "server/certificate/certificate.proto", "CertificateService"},
	{iface[gpgkeypkg.GPGKeyServiceServer](), "server/gpgkey/gpgkey.proto", "GPGKeyService"},
	{iface[repopkg.RepoServerServiceServer](), "reposerver/repository/repository.proto", "RepoServerService"},
	{iface[commitpkg.CommitServiceServer](), "commitserver/commit/commit.proto", "CommitService"},
	{iface[cmppkg.ConfigManagementPluginServiceServer](), "cmpserver/plugin/plugin.proto", "ConfigManagementPluginService"},
}

// Types that are one value in JSON.
var special = map[string]string{
	"k8s.io/apimachinery/pkg/apis/meta/v1.Time":                                                     "time",
	"k8s.io/apimachinery/pkg/apis/meta/v1.MicroTime":                                                "microtime",
	"k8s.io/apimachinery/pkg/apis/meta/v1.FieldsV1":                                                 "raw",
	"k8s.io/apimachinery/pkg/util/intstr.IntOrString":                                               "intstr",
	"k8s.io/apimachinery/pkg/runtime.RawExtension":                                                  "raw",
	"k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1.JSON":                                 "raw",
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1.ResourceOverride":                 "override",
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1.ApplicationSourcePluginParameter": "parameter",
}

var (
	marshaler   = iface[json.Marshaler]()
	unmarshaler = iface[json.Unmarshaler]()
)

type field struct {
	JSON    string // empty for a message whose fields are inlined
	Number  int    // 0 when the field is not sent
	Type    string
	Flags   string
	Go      string // Go type, for error messages
	Proto   string // proto name, for query parameters
	goField reflect.StructField
}

type message struct {
	Go     string
	Proto  string
	Fields []field
	typ    reflect.Type
}

var messages = map[reflect.Type]string{}
var byID = map[string]*message{}
var order []string

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}

func fullName(t reflect.Type) string { return t.PkgPath() + "." + t.Name() }

func messageID(t reflect.Type) string {
	pkg := t.PkgPath()
	for _, p := range [][2]string{
		{"github.com/argoproj/argo-cd/v3/pkg/apis/application/", ""}, {"github.com/argoproj/argo-cd/v3/pkg/apiclient/", ""},
		{"github.com/argoproj/argo-cd/v3/reposerver/apiclient", "reposerver"}, {"github.com/argoproj/argo-cd/v3/commitserver/apiclient", "commitserver"},
		{"github.com/argoproj/argo-cd/v3/cmpserver/apiclient", "cmpserver"}, {"github.com/argoproj/argo-cd/v3/server/settings/", ""},
		{"k8s.io/api/", ""}, {"k8s.io/apimachinery/pkg/apis/", ""}, {"k8s.io/apimachinery/pkg/", ""}, {"k8s.io/apiextensions-apiserver/pkg/apis/", ""},
		{"google.golang.org/protobuf/types/known/", ""},
	} {
		if strings.HasPrefix(pkg, p[0]) {
			pkg = p[1] + strings.TrimPrefix(pkg, p[0])
			break
		}
	}
	return strings.ReplaceAll(pkg, "/", ".") + "." + t.Name()
}

func protoName(t reflect.Type) string {
	p := reflect.New(t).Interface()
	if m, ok := p.(interface {
		Reset()
		String() string
		ProtoMessage()
	}); ok {
		if n := gogoproto.MessageName(m); n != "" {
			return n
		}
		return golangproto.MessageName(m)
	}
	return ""
}

func walk(t reflect.Type) string {
	if id, ok := messages[t]; ok {
		return id
	}
	id := messageID(t)
	if byID[id] != nil {
		fail("two messages with id %s", id)
	}
	messages[t] = id
	m := &message{Go: t.String(), Proto: protoName(t), typ: t}
	byID[id] = m
	order = append(order, id)
	name := fullName(t)
	// The marshaller of ApplicationDestination does what the default one does.
	custom := reflect.PointerTo(t).Implements(marshaler) || reflect.PointerTo(t).Implements(unmarshaler)
	if custom && special[name] == "" && t.Name() != "ApplicationDestination" {
		fail("%s has a custom JSON format", name)
	}
	for i := range t.NumField() {
		if f, ok := structField(t, t.Field(i)); ok {
			m.Fields = append(m.Fields, f...)
		}
	}
	return id
}

func structField(owner reflect.Type, f reflect.StructField) ([]field, bool) {
	if strings.HasPrefix(f.Name, "XXX_") || !f.IsExported() {
		return nil, false
	}
	if one := f.Tag.Get("protobuf_oneof"); one != "" {
		return oneof(owner, f), true
	}
	tag := f.Tag.Get("protobuf")
	jsonTag := f.Tag.Get("json")
	parts := strings.Split(jsonTag, ",")
	jsonName := parts[0]
	inline := f.Anonymous && jsonName == ""
	if jsonName == "" && !inline {
		jsonName = f.Name
	}
	if jsonTag == "-" {
		if tag != "" {
			fail("%s.%s is sent but not in JSON", owner, f.Name)
		}
		return nil, false
	}
	if tag == "" && inline && f.Type.Kind() == reflect.Struct {
		// metav1.TypeMeta: `kind` and `apiVersion` are JSON fields that are never sent.
		var out []field
		for i := range f.Type.NumField() {
			inner, ok := structField(f.Type, f.Type.Field(i))
			if ok {
				for j := range inner {
					inner[j].Number = 0
				}
				out = append(out, inner...)
			}
		}
		return out, true
	}
	out := field{goField: f}
	if !inline {
		out.JSON = jsonName
	}
	for _, option := range parts[1:] {
		switch option {
		case "omitempty":
			out.Flags += "o"
		case "omitzero":
			out.Flags += "z"
		case "inline", "":
		default:
			fail("%s.%s: JSON option %q", owner, f.Name, option)
		}
	}
	proto2 := true
	for i, part := range strings.Split(tag, ",") {
		switch {
		case i == 1:
			out.Number, _ = strconv.Atoi(part)
		case part == "req":
			out.Flags += "r"
		case part == "proto3":
			proto2 = false
		case strings.HasPrefix(part, "name="):
			out.Proto = part[5:]
		case strings.HasPrefix(part, "json="):
			fail("%s.%s: the protobuf tag has a JSON name; query parameters would accept it too", owner, f.Name)
		}
	}
	if !proto2 {
		out.Flags += "3"
	}
	if f.Type.Kind() != reflect.Pointer && (f.Type.Kind() != reflect.Slice || strings.HasSuffix(owner.PkgPath(), "/v1alpha1")) {
		// `req` in tags that somebody wrote by hand means nothing.
		out.Flags = strings.ReplaceAll(out.Flags, "r", "")
	}
	out.Type = typeOf(owner.String()+"."+f.Name, f.Type)
	if out.Go = goType(f.Type); out.Go == implied(out.Type) {
		out.Go = ""
	}
	return []field{out}, true
}

func oneof(owner reflect.Type, f reflect.StructField) []field {
	wrappers := reflect.New(owner).Interface().(interface{ XXX_OneofWrappers() []any }).XXX_OneofWrappers()
	var out []field
	for _, w := range wrappers {
		t := reflect.TypeOf(w)
		if !t.Implements(f.Type) {
			continue
		}
		inner, _ := structField(owner, t.Elem().Field(0))
		inner[0].JSON = inner[0].Proto
		inner[0].Flags = "o1"
		inner[0].Go = goType(f.Type)
		out = append(out, inner...)
	}
	return out
}

// goType is the type as Go prints it in error messages.
func goType(t reflect.Type) string {
	if t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	return t.String()
}

// implied is the Go type that a reader assumes when the schema does not name one.
func implied(t string) string {
	switch {
	case strings.HasPrefix(t, "*"):
		return implied(t[1:])
	case strings.HasPrefix(t, "[]*"), strings.HasPrefix(t, "{}*"):
		return implied(t[:2]+"\x00") + "*" + implied(t[3:])
	case strings.HasPrefix(t, "[]"):
		return "[]" + implied(t[2:])
	case strings.HasPrefix(t, "{}"):
		return "map[string]" + implied(t[2:])
	case t == "\x00":
		return ""
	case t == "microtime":
		return "v1.MicroTime"
	case t == "intstr":
		return "intstr.IntOrString"
	case strings.HasPrefix(t, "override@"), strings.HasPrefix(t, "parameter@"):
		return byID[t[strings.Index(t, "@")+1:]].Go
	case strings.HasPrefix(t, "@"):
		return byID[t[1:]].Go
	case t == "bytes":
		return "[]uint8"
	case t == "time":
		return "v1.Time"
	}
	return t
}

func typeOf(where string, t reflect.Type) string {
	if s := special[fullName(t)]; s != "" && t.Name() != "" {
		switch s {
		case "override", "parameter":
			return s + "@" + walk(t)
		}
		return s
	}
	switch t.Kind() {
	case reflect.Pointer:
		return "*" + typeOf(where, t.Elem())
	case reflect.Slice:
		if t.Elem().Kind() == reflect.Uint8 {
			return "bytes"
		}
		return "[]" + typeOf(where, t.Elem())
	case reflect.Map:
		if t.Key().Kind() != reflect.String {
			fail("%s: map key %s", where, t.Key())
		}
		return "{}" + typeOf(where, t.Elem())
	case reflect.Struct:
		return "@" + walk(t)
	case reflect.String, reflect.Bool, reflect.Int32, reflect.Int64, reflect.Uint32, reflect.Uint64, reflect.Float64, reflect.Float32:
		return t.Kind().String()
	}
	fail("%s: type %s", where, t)
	return ""
}

type method struct {
	Name    string
	Request string
	Answer  string
	Stream  string // c: client streaming, s: server streaming
	routes  []route
	request reflect.Type
	answer  reflect.Type
}

type route struct {
	Verb, Path, Body string
}

func streamMessage(t reflect.Type, name string) reflect.Type {
	m, ok := t.MethodByName(name)
	if !ok {
		return nil
	}
	if name == "Recv" {
		return m.Type.Out(0).Elem()
	}
	return m.Type.In(0).Elem()
}

func describe(s service, file *descriptorpb.FileDescriptorProto) (string, []method) {
	for _, d := range file.GetService() {
		if d.GetName() != s.name {
			continue
		}
		full := d.GetName()
		if file.GetPackage() != "" {
			full = file.GetPackage() + "." + full
		}
		var methods []method
		for _, md := range d.GetMethod() {
			gm, ok := s.iface.MethodByName(md.GetName())
			if !ok {
				fail("no method %s", md.GetName())
			}
			m := method{Name: md.GetName()}
			ft := gm.Type
			if md.GetClientStreaming() {
				stream := ft.In(0)
				m.request, m.Stream = streamMessage(stream, "Recv"), "c"
				if md.GetServerStreaming() {
					m.answer, m.Stream = streamMessage(stream, "Send"), "cs"
				} else {
					m.answer = streamMessage(stream, "SendAndClose")
				}
			} else if md.GetServerStreaming() {
				m.request, m.answer, m.Stream = ft.In(0).Elem(), streamMessage(ft.In(1), "Send"), "s"
			} else {
				m.request, m.answer = ft.In(1).Elem(), ft.Out(0).Elem()
			}
			m.Request, m.Answer = walk(m.request), walk(m.answer)
			if rule, ok := proto.GetExtension(md.GetOptions(), annotations.E_Http).(*annotations.HttpRule); ok && rule != nil {
				for _, r := range append([]*annotations.HttpRule{rule}, rule.GetAdditionalBindings()...) {
					m.routes = append(m.routes, httpRoute(r))
				}
			}
			methods = append(methods, m)
		}
		return full, methods
	}
	fail("no service %s", s.name)
	return "", nil
}

func httpRoute(r *annotations.HttpRule) route {
	if r.GetResponseBody() != "" {
		fail("response_body is not supported")
	}
	switch p := r.GetPattern().(type) {
	case *annotations.HttpRule_Get:
		return route{"GET", p.Get, r.GetBody()}
	case *annotations.HttpRule_Post:
		return route{"POST", p.Post, r.GetBody()}
	case *annotations.HttpRule_Put:
		return route{"PUT", p.Put, r.GetBody()}
	case *annotations.HttpRule_Delete:
		return route{"DELETE", p.Delete, r.GetBody()}
	case *annotations.HttpRule_Patch:
		return route{"PATCH", p.Patch, r.GetBody()}
	}
	fail("unknown route %v", r)
	return route{}
}

func unzip(data []byte) []byte {
	r, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		panic(err)
	}
	out, err := io.ReadAll(r)
	if err != nil {
		panic(err)
	}
	return out
}

func descriptor(name string) []byte {
	if d := gogoproto.FileDescriptor(name); d != nil {
		return unzip(d)
	}
	if d := golangproto.FileDescriptor(name); d != nil { //nolint:staticcheck
		return unzip(d)
	}
	return nil
}

// ---------------------------------------------------------------------------------------------------------------------

var docs = map[string]string{} // "Type" and "Type.Field" by package directory

func loadDocs(dir string) {
	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, dir, func(i os.FileInfo) bool { return !strings.HasSuffix(i.Name(), "_test.go") }, parser.ParseComments)
	if err != nil {
		panic(err)
	}
	for _, pkg := range pkgs {
		for _, file := range pkg.Files {
			for _, d := range file.Decls {
				g, ok := d.(*ast.GenDecl)
				if !ok || g.Tok != token.TYPE {
					continue
				}
				for _, s := range g.Specs {
					ts := s.(*ast.TypeSpec)
					key := dir + "." + ts.Name.Name
					doc := ts.Doc
					if doc == nil {
						doc = g.Doc
					}
					docs[key] = clean(doc)
					switch t := ts.Type.(type) {
					case *ast.StructType:
						for _, f := range t.Fields.List {
							for _, n := range f.Names {
								docs[key+"."+n.Name] = clean(f.Doc)
							}
						}
					case *ast.InterfaceType:
						for _, f := range t.Methods.List {
							for _, n := range f.Names {
								docs[key+"."+n.Name] = clean(f.Doc)
							}
						}
					}
				}
			}
		}
	}
}

var skipLine = regexp.MustCompile(`^(\+|TODO|nolint)`)

func clean(g *ast.CommentGroup) string {
	if g == nil {
		return ""
	}
	var lines []string
	for _, l := range strings.Split(strings.TrimSpace(g.Text()), "\n") {
		if !skipLine.MatchString(l) {
			lines = append(lines, strings.TrimRight(l, " "))
		}
	}
	return strings.ReplaceAll(strings.TrimSpace(strings.Join(lines, "\n")), "*/", "*\\/")
}

func writeDoc(b *strings.Builder, indent, text string) {
	if text == "" {
		return
	}
	lines := strings.Split(text, "\n")
	if len(lines) == 1 {
		fmt.Fprintf(b, "%s/** %s */\n", indent, lines[0])
		return
	}
	fmt.Fprintf(b, "%s/**\n", indent)
	for _, l := range lines {
		fmt.Fprintf(b, "%s\n", strings.TrimRight(indent+" * "+l, " "))
	}
	fmt.Fprintf(b, "%s */\n", indent)
}

func exported(path string) map[string]bool {
	data, err := os.ReadFile(path)
	if err != nil {
		panic(err)
	}
	out := map[string]bool{}
	for _, m := range regexp.MustCompile(`(?m)^export (?:interface|type) (\w+)`).FindAllStringSubmatch(string(data), -1) {
		out[m[1]] = true
	}
	return out
}

type tsWriter struct {
	api, repo, kube map[string]bool
	names           map[string]string // message id to TypeScript name
	imports         map[string]map[string]bool
	source          string
	queue           []string
	done            map[string]bool
}

// name returns the TypeScript name of a message and notes the import or generation it needs.
func (w *tsWriter) name(id string) string {
	if n, ok := w.names[id]; ok {
		w.use(id, n)
		return n
	}
	pkg, short := id[:strings.LastIndex(id, ".")], id[strings.LastIndex(id, ".")+1:]
	n := short
	switch {
	case id == "v1alpha1.ResourceOverride" || id == "v1alpha1.ApplicationSourcePluginParameter":
	case pkg == "v1alpha1" && w.api[short], pkg == "reposerver" && w.repo[short]:
	default:
		for other, taken := range w.names {
			if taken == n && other != id {
				n = strings.ToUpper(pkg[:1]) + strings.Replace(pkg[1:], "mpserver", "mp", 1) + short
			}
		}
	}
	w.names[id] = n
	w.use(id, n)
	return n
}

func (w *tsWriter) use(id, n string) {
	pkg, short := id[:strings.LastIndex(id, ".")], id[strings.LastIndex(id, ".")+1:]
	switch {
	case id == "v1alpha1.ResourceOverride":
		w.push(id)
	case pkg == "meta.v1" && w.kube[short]:
		w.imports["../kube/types.ts"][n] = true
	case pkg == "meta.v1" && w.api[short]:
		w.imports["../api/types.ts"][n] = true
	case pkg == "v1alpha1" && w.api[short]:
		w.imports["../api/types.ts"][n] = true
	case pkg == "reposerver" && w.repo[short]:
		w.imports["../repo/types.ts"][n] = true
	default:
		w.push(id)
	}
}

func (w *tsWriter) push(id string) {
	if !w.done[id] {
		w.done[id] = true
		w.queue = append(w.queue, id)
	}
}

func (w *tsWriter) ts(t string, bytesType string) string {
	switch {
	case strings.HasPrefix(t, "*"):
		return w.ts(t[1:], bytesType)
	case strings.HasPrefix(t, "[]"):
		return w.ts(t[2:], bytesType) + "[]"
	case strings.HasPrefix(t, "{}"):
		return "Record<string, " + w.ts(t[2:], bytesType) + ">"
	case strings.Contains(t, "@"):
		return w.name(t[strings.Index(t, "@")+1:])
	}
	switch t {
	case "string", "time", "microtime":
		return "string"
	case "bool":
		return "boolean"
	case "bytes":
		return bytesType
	case "raw":
		return "unknown"
	case "intstr":
		return "number | string"
	}
	return "number"
}

var overrideDoc = `Customises how a kind of resource is compared and how its health is assessed.

These are the field names of the JSON format; the lists of ignored fields are YAML texts there.`

func (w *tsWriter) message(b *strings.Builder, id string, dirs map[string]string) {
	m := byID[id]
	key := dirs[m.typ.PkgPath()] + "." + m.typ.Name()
	n := w.names[id]
	if id == "v1alpha1.ResourceOverride" {
		writeDoc(b, "", overrideDoc)
		fmt.Fprintf(b, "export interface %s {\n  'health.lua'?: string;\n  'health.lua.useOpenLibs'?: boolean;\n  actions?: string;\n  ignoreDifferences?: string;\n  ignoreResourceUpdates?: string;\n  knownTypeFields?: %s[];\n}\n\n", n, w.name("v1alpha1.KnownTypeField"))
		return
	}
	doc := docs[key]
	if doc == "" {
		doc = "Message `" + m.Proto + "`."
	}
	writeDoc(b, "", doc)
	if len(m.Fields) == 0 {
		fmt.Fprintf(b, "export type %s = Record<string, never>;\n\n", n)
		return
	}
	fmt.Fprintf(b, "export interface %s {\n", n)
	bytesType := "Uint8Array"
	if strings.HasPrefix(id, "v1alpha1.") {
		bytesType = "string"
	}
	for _, f := range m.Fields {
		if f.JSON == "" {
			fail("%s has an inlined message", id)
		}
		writeDoc(b, "  ", docs[key+"."+f.goField.Name])
		name := f.JSON
		if !regexp.MustCompile(`^[A-Za-z_]\w*$`).MatchString(name) {
			name = "'" + name + "'"
		}
		opt, null := "", ""
		if strings.ContainsAny(f.Flags, "oz") && !strings.Contains(f.Flags, "r") {
			opt = "?"
		} else if !strings.Contains(f.Flags, "o") && (strings.HasPrefix(f.Type, "*") || strings.HasPrefix(f.Type, "[]") || strings.HasPrefix(f.Type, "{}")) {
			null = " | null"
		}
		fmt.Fprintf(b, "  %s%s: %s%s;\n", name, opt, w.ts(f.Type, bytesType), null)
	}
	b.WriteString("}\n\n")
}

// tsMethod turns ListOCITags into listOciTags.
func tsMethod(name string) string {
	runes := []rune(name)
	upper := func(i int) bool { return i >= 0 && i < len(runes) && runes[i] >= 'A' && runes[i] <= 'Z' }
	var out strings.Builder
	for i, r := range runes {
		if upper(i) && (i == 0 || upper(i-1) && (upper(i+1) || i+1 == len(runes))) {
			r += 'a' - 'A'
		}
		out.WriteRune(r)
	}
	return out.String()
}

func protoFile(name string) *descriptorpb.FileDescriptorProto {
	fd := &descriptorpb.FileDescriptorProto{}
	if err := proto.Unmarshal(descriptor(name), fd); err != nil {
		panic(err)
	}
	return fd
}

func main() {
	if len(os.Args) == 1 {
		answerQuestions()
		return
	}
	argo, repo := os.Args[1], os.Args[2]
	type described struct {
		full    string
		methods []method
		service service
	}
	var all []described
	files := map[string][]byte{}
	for _, s := range services {
		full, methods := describe(s, protoFile(s.file))
		all = append(all, described{full, methods, s})
	}
	collectFiles(files)

	// The schema.
	var b strings.Builder
	b.WriteString("{\"messages\":{\n")
	for i, id := range order {
		m := byID[id]
		var fields []any
		for _, f := range m.Fields {
			entry := []any{f.JSON, f.Number, f.Type, f.Flags, f.Go, f.Proto}
			if f.Proto == f.JSON {
				entry[5] = ""
			}
			for len(entry) > 3 && entry[len(entry)-1] == "" {
				entry = entry[:len(entry)-1]
			}
			fields = append(fields, entry)
		}
		if fields == nil {
			fields = []any{}
		}
		data, _ := json.Marshal([]any{m.Go, m.Proto, fields})
		sep := ","
		if i == len(order)-1 {
			sep = ""
		}
		fmt.Fprintf(&b, "%q:%s%s\n", id, data, sep)
	}
	b.WriteString("},\"services\":{\n")
	for i, s := range all {
		var methods []any
		for _, m := range s.methods {
			entry := []any{m.Name, tsMethod(m.Name), m.Request, m.Answer, m.Stream}
			for _, r := range m.routes {
				route := []any{r.Verb, r.Path}
				if r.Body != "" {
					route = append(route, r.Body)
				}
				entry = append(entry, route)
			}
			methods = append(methods, entry)
		}
		var lines []string
		for _, m := range methods {
			data, _ := json.Marshal(m)
			lines = append(lines, string(data))
		}
		sep := ","
		if i == len(all)-1 {
			sep = ""
		}
		fmt.Fprintf(&b, "%q:[%q,[\n%s\n]]%s\n", s.full, s.service.file, strings.Join(lines, ",\n"), sep)
	}
	b.WriteString("}}\n")
	write(filepath.Join(repo, "assets/rpc-schema.json"), []byte(b.String()))
	writeDescriptors(filepath.Join(repo, "assets/rpc-descriptors.json"))

	// The types.
	dirs := map[string]string{}
	for pkg, dir := range map[string]string{
		"github.com/argoproj/argo-cd/v3/reposerver/apiclient": "reposerver/apiclient", "github.com/argoproj/argo-cd/v3/commitserver/apiclient": "commitserver/apiclient",
		"github.com/argoproj/argo-cd/v3/cmpserver/apiclient": "cmpserver/apiclient", "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1": "pkg/apis/application/v1alpha1",
	} {
		dirs[pkg] = filepath.Join(argo, dir)
	}
	for _, t := range byID {
		if p := t.typ.PkgPath(); dirs[p] == "" && strings.HasPrefix(p, "github.com/argoproj/argo-cd/v3/") {
			dirs[p] = filepath.Join(argo, strings.TrimPrefix(p, "github.com/argoproj/argo-cd/v3/"))
		}
	}
	loaded := map[string]bool{}
	for _, dir := range dirs {
		if !loaded[dir] {
			loaded[dir] = true
			loadDocs(dir)
		}
	}
	w := &tsWriter{
		api: exported(filepath.Join(repo, "src/api/types.ts")), repo: exported(filepath.Join(repo, "src/repo/types.ts")),
		kube:  exported(filepath.Join(repo, "src/kube/types.ts")),
		names: map[string]string{}, done: map[string]bool{},
		imports: map[string]map[string]bool{"../api/types.ts": {}, "../repo/types.ts": {}, "../kube/types.ts": {}},
	}
	// Names of the API and repo server types are taken first.
	for _, id := range order {
		if strings.HasPrefix(id, "v1alpha1.") || strings.HasPrefix(id, "reposerver.") {
			short := id[strings.Index(id, ".")+1:]
			if w.api[short] && strings.HasPrefix(id, "v1alpha1.") || w.repo[short] && strings.HasPrefix(id, "reposerver.") {
				w.names[id] = short
			}
		}
	}

	var s strings.Builder
	interfaces := []string{}
	for _, d := range all {
		dir := dirs[d.service.iface.PkgPath()]
		key := dir + "." + d.service.name + "Server"
		short := d.service.name
		interfaces = append(interfaces, short)
		client := dir + "." + d.service.name + "Client"
		writeDoc(&s, "", "Methods of the gRPC service `"+d.full+"`.")
		fmt.Fprintf(&s, "export interface %s<Extra extends unknown[] = ClientExtra> {\n", short)
		for _, m := range d.methods {
			doc := docs[key+"."+m.Name]
			if doc == "" {
				doc = docs[client+"."+m.Name]
			}
			writeDoc(&s, "  ", doc)
			request := ""
			if m.Request != "emptypb.Empty" {
				t := w.name(m.Request)
				if strings.Contains(m.Stream, "c") {
					request = "requests: AsyncIterable<" + t + ">, "
				} else {
					request = "request: " + t + ", "
				}
			}
			answer := "void"
			if m.Answer != "emptypb.Empty" {
				answer = w.name(m.Answer)
			}
			if strings.Contains(m.Stream, "s") {
				answer = "AsyncIterable<" + answer + ">"
			} else {
				answer = "Promise<" + answer + ">"
			}
			fmt.Fprintf(&s, "  %s(%s...extra: Extra): %s;\n", tsMethod(m.Name), request, answer)
		}
		s.WriteString("}\n\n")
	}
	serviceImports := map[string]map[string]bool{}
	for path, set := range w.imports {
		serviceImports[path] = set
		w.imports[path] = map[string]bool{}
	}
	fromMessages := map[string]bool{}
	for _, id := range w.queue {
		fromMessages[w.names[id]] = true
	}

	header := "/**\n * %s\n *\n * Generated from the .proto files of Argo CD v3.6.7 by oracles/rpc; do not edit.\n */\n"
	var mb strings.Builder
	for len(w.queue) > 0 {
		id := w.queue[0]
		w.queue = w.queue[1:]
		w.message(&mb, id, dirs)
	}
	var mh strings.Builder
	fmt.Fprintf(&mh, header, "Messages of the gRPC services that are not API objects or part of the repo server's contract.")
	writeImports(&mh, w.imports)
	write(filepath.Join(repo, "src/rpc/messages.ts"), []byte(strings.TrimRight(mh.String()+mb.String(), "\n")+"\n"))

	var sh strings.Builder
	fmt.Fprintf(&sh, header, "The gRPC services of Argo CD as TypeScript interfaces.\n *\n * The same interface describes a client and an implementation; they differ in the last argument (`Extra`): clients take\n * optional {@link CallOptions}, implementations get a {@link ServerCall}.")
	serviceImports["./messages.ts"] = fromMessages
	serviceImports["./call.ts"] = map[string]bool{"CallOptions": true, "ServerCall": true}
	writeImports(&sh, serviceImports)
	sh.WriteString("/** Last argument of a client method. */\nexport type ClientExtra = [options?: CallOptions];\n\n/** Last argument of an implemented method. */\nexport type ServerExtra = [call: ServerCall];\n\n")
	sh.WriteString(s.String())
	sh.WriteString("/** All services by their full gRPC name. */\nexport interface Services<Extra extends unknown[] = ClientExtra> {\n")
	for i, d := range all {
		fmt.Fprintf(&sh, "  '%s': %s<Extra>;\n", d.full, interfaces[i])
	}
	sh.WriteString("}\n")
	write(filepath.Join(repo, "src/rpc/services.ts"), []byte(sh.String()))
	fmt.Println(len(order), "messages")
}

func writeImports(b *strings.Builder, imports map[string]map[string]bool) {
	var paths []string
	for p := range imports {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	for _, p := range paths {
		var names []string
		for n := range imports[p] {
			names = append(names, n)
		}
		if len(names) == 0 {
			continue
		}
		sort.Strings(names)
		fmt.Fprintf(b, "import type { %s } from '%s';\n", strings.Join(names, ", "), p)
	}
	b.WriteString("\n")
}

func write(path string, data []byte) {
	if err := os.WriteFile(path, data, 0o644); err != nil {
		panic(err)
	}
}

func collectFiles(files map[string][]byte) {
	for _, s := range services[:13] {
		files[s.file] = descriptor(s.file)
	}
}

// The original serves only the descriptors that Go's protobuf module knows. Those of its own services are registered
// with gogo/protobuf, so clients cannot get them.
var reflectedFiles = []protoreflect.FileDescriptor{
	healthpb.File_grpc_health_v1_health_proto,
	reflectionpb.File_grpc_reflection_v1_reflection_proto,
	reflectionalphapb.File_grpc_reflection_v1alpha_reflection_proto,
}

func writeDescriptors(path string) {
	type file struct {
		Path       string   `json:"path"`
		Symbols    []string `json:"symbols"`
		Descriptor []byte   `json:"descriptor"`
	}
	files := []file{}
	for _, fd := range reflectedFiles {
		data, err := proto.Marshal(protodesc.ToFileDescriptorProto(fd))
		if err != nil {
			panic(err)
		}
		files = append(files, file{fd.Path(), symbols(fd), data})
	}
	data, _ := json.Marshal(files)
	write(path, append(data, '\n'))
}

// Everything that has a name in a file.
func symbols(fd protoreflect.FileDescriptor) []string {
	names := []string{}
	add := func(d protoreflect.Descriptor) { names = append(names, string(d.FullName())) }
	enums := func(list protoreflect.EnumDescriptors) {
		for i := range list.Len() {
			add(list.Get(i))
			for j := range list.Get(i).Values().Len() {
				add(list.Get(i).Values().Get(j))
			}
		}
	}
	var messages func(list protoreflect.MessageDescriptors)
	messages = func(list protoreflect.MessageDescriptors) {
		for i := range list.Len() {
			m := list.Get(i)
			add(m)
			for j := range m.Fields().Len() {
				add(m.Fields().Get(j))
			}
			for j := range m.Oneofs().Len() {
				add(m.Oneofs().Get(j))
			}
			enums(m.Enums())
			messages(m.Messages())
		}
	}
	messages(fd.Messages())
	enums(fd.Enums())
	for i := range fd.Services().Len() {
		service := fd.Services().Get(i)
		add(service)
		for j := range service.Methods().Len() {
			add(service.Methods().Get(j))
		}
	}
	return names
}
