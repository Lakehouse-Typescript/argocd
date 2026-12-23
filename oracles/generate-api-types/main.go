// Generates src/api/types.ts from the Go types of Argo CD's CRDs.
//
//	generate-api-types <argo-cd>/pkg/apis/application/v1alpha1 > src/api/types.ts
package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var external = map[string]string{
	"metav1.Time": "string", "metav1.ObjectMeta": "ObjectMeta", "metav1.ListMeta": "ListMeta", "metav1.LabelSelector": "LabelSelector",
	"time.Time": "string", "metav1.Duration": "string", "json.RawMessage": "unknown", "intstr.IntOrString": "number | string",
	"apiextensionsv1.JSON": "unknown", "runtime.RawExtension": "JsonObject", "metav1.GroupKind": "GroupKind",
	"synccommon.OperationPhase": "OperationPhase", "synccommon.ResultCode": "ResultCode", "synccommon.HookType": "HookType", "synccommon.SyncPhase": "SyncPhase",
	"health.HealthStatusCode": "HealthStatusCode", "metav1.FieldsV1": "JsonObject", "metav1.TypeMeta": "", "corev1.SecretKeySelector": "SecretKeySelector",
	"v1.SecretKeySelector": "SecretKeySelector", "rbacv1.PolicyRule": "JsonObject", "corev1.NodeSystemInfo": "NodeSystemInfo", "corev1.ResourceName": "string",
	"corev1.ObjectReference": "JsonObject", "corev1.LoadBalancerIngress": "LoadBalancerIngress", "watch.EventType": "'ADDED' | 'MODIFIED' | 'DELETED' | 'BOOKMARK' | 'ERROR'",
	"schema.GroupVersionResource": "GroupVersionResource", "unstructured.Unstructured": "KubernetesObject", "metav1.APIResource": "JsonObject", "kube.ResourceKey": "ResourceKey",
	"rest.TLSClientConfig": "JsonObject", "types.UID": "string",
}

var skip = regexp.MustCompile(`^(\s*\+|TODO|nolint|Deprecated-marker)`)

func comment(groups ...*ast.CommentGroup) string {
	for _, g := range groups {
		if g == nil { continue }
		var lines []string
		for _, l := range strings.Split(strings.TrimSpace(g.Text()), "\n") {
			if !skip.MatchString(l) { lines = append(lines, strings.TrimRight(l, " ")) }
		}
		text := strings.TrimSpace(strings.Join(lines, "\n"))
		if text != "" { return strings.ReplaceAll(text, "*/", "*\\/") }
	}
	return ""
}

func doc(indent, text string) {
	if text == "" { return }
	lines := strings.Split(text, "\n")
	if len(lines) == 1 { fmt.Printf("%s/** %s */\n", indent, lines[0]); return }
	fmt.Printf("%s/**\n", indent)
	for _, l := range lines { fmt.Printf("%s\n", strings.TrimRight(indent+" * "+l, " ")) }
	fmt.Printf("%s */\n", indent)
}

var used = map[string]bool{}
var local = map[string]bool{}
var unknown = map[string]bool{}

func typ(e ast.Expr) string {
	switch t := e.(type) {
	case *ast.StarExpr:
		return typ(t.X)
	case *ast.Ident:
		switch t.Name {
		case "string": return "string"
		case "bool": return "boolean"
		case "uint64": return "number | bigint"
		case "int", "int32", "int64", "uint", "uint32", "float64", "float32", "uint8", "uint16", "int16": return "number"
		case "any": return "unknown"
		}
		used[t.Name] = true
		return t.Name
	case *ast.ArrayType:
		if id, ok := t.Elt.(*ast.Ident); ok && id.Name == "byte" { return "string" }
		inner := typ(t.Elt)
		if strings.Contains(inner, " ") { inner = "(" + inner + ")" }
		return inner + "[]"
	case *ast.MapType:
		return "Record<string, " + typ(t.Value) + ">"
	case *ast.SelectorExpr:
		name := t.X.(*ast.Ident).Name + "." + t.Sel.Name
		if v, ok := external[name]; ok { return v }
		unknown[name] = true
		return "unknown"
	case *ast.InterfaceType:
		return "unknown"
	}
	unknown[fmt.Sprintf("%T", e)] = true
	return "unknown"
}

func main() {
	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, os.Args[1], func(i os.FileInfo) bool {
		n := i.Name()
		return !strings.HasSuffix(n, "_test.go") && n != "generated.pb.go" && !strings.HasPrefix(n, "zz_") && n != "openapi_generated.go"
	}, parser.ParseComments)
	if err != nil { panic(err) }
	type decl struct { spec *ast.TypeSpec; doc string }
	types := map[string]decl{}
	enums := map[string][]string{}
	enumDocs := map[string]map[string]string{}
	for _, f := range pkgs["v1alpha1"].Files {
		for _, d := range f.Decls {
			g, ok := d.(*ast.GenDecl)
			if !ok { continue }
			for _, s := range g.Specs {
				switch s := s.(type) {
				case *ast.TypeSpec:
					types[s.Name.Name] = decl{s, comment(s.Doc, g.Doc)}
					local[s.Name.Name] = true
				case *ast.ValueSpec:
					if g.Tok != token.CONST || len(s.Values) != 1 { continue }
					lit, ok := s.Values[0].(*ast.BasicLit)
					if !ok || lit.Kind != token.STRING { continue }
					name := ""
					if id, ok := s.Type.(*ast.Ident); ok { name = id.Name }
					if name == "" { continue }
					v, _ := strconv.Unquote(lit.Value)
					enums[name] = append(enums[name], v)
					if enumDocs[name] == nil { enumDocs[name] = map[string]string{} }
					enumDocs[name][v] = comment(s.Doc, s.Comment)
				}
			}
		}
	}
	roots := []string{"Application", "ApplicationList", "ApplicationWatchEvent", "AppProject", "AppProjectList", "ApplicationSet", "ApplicationSetList", "ApplicationSetWatchEvent",
		"Cluster", "ClusterList", "Repository", "RepositoryList", "RepoCreds", "RepoCredsList", "RepositoryCertificate", "RepositoryCertificateList", "GnuPGPublicKey", "GnuPGPublicKeyList",
		"ApplicationTree", "ResourceDiff", "RevisionMetadata", "ChartDetails", "OCIMetadata", "HostInfo", "ResourceAction", "ResourceOverride", "KustomizeOptions", "HelmOptions", "RefTarget", "ConfigManagementPlugin", "OverrideIgnoreDiff", "KnownTypeField", "ApplicationSetTree"}
	done := map[string]bool{}
	queue := append([]string{}, roots...)
	var body strings.Builder
	_ = body
	var out []func()
	for len(queue) > 0 {
		name := queue[0]
		queue = queue[1:]
		if done[name] { continue }
		done[name] = true
		d, ok := types[name]
		if !ok { fmt.Fprintln(os.Stderr, "missing", name); continue }
		used = map[string]bool{}
		// Collect dependencies with a dry run.
		switch t := d.spec.Type.(type) {
		case *ast.StructType:
			for _, f := range t.Fields.List { if len(f.Names) > 0 || f.Tag == nil || !strings.HasPrefix(tag(f).Get("json"), ",omitempty") { typ(f.Type) } }
		default:
			typ(d.spec.Type)
		}
		var deps []string
		for u := range used { deps = append(deps, u) }
		sort.Strings(deps)
		queue = append(queue, deps...)
		out = append(out, func() {
			doc("", d.doc)
			if values := enums[name]; len(values) > 0 {
				seen := map[string]bool{}
				fmt.Printf("export type %s =", name)
				for _, v := range values {
					if seen[v] { continue }
					seen[v] = true
					fmt.Printf("\n  | %s", "'"+v+"'")
				}
				fmt.Print(";\n\n")
				return
			}
			st, ok := d.spec.Type.(*ast.StructType)
			if !ok { fmt.Printf("export type %s = %s;\n\n", name, typ(d.spec.Type)); return }
			extends := []string{}
			for _, f := range st.Fields.List {
				if len(f.Names) == 0 {
					n := typ(f.Type)
					if n != "" && strings.Contains(string(tag(f)), "inline") || f.Tag == nil && n != "" { extends = append(extends, n) }
				}
			}
			fmt.Printf("export interface %s", name)
			if len(extends) > 0 { fmt.Printf(" extends %s", strings.Join(extends, ", ")) }
			fmt.Print(" {\n")
			if strings.Contains(fmt.Sprint(fieldNames(st)), "TypeMeta") || hasTypeMeta(st) { fmt.Print("  apiVersion?: string;\n  kind?: string;\n") }
			for _, f := range st.Fields.List {
				if len(f.Names) == 0 && (f.Tag == nil || strings.Contains(string(tag(f)), "inline")) { continue }
				j := tag(f).Get("json")
				parts := strings.Split(j, ",")
				n := parts[0]
				if n == "-" { continue }
				if n == "" && len(f.Names) == 0 {
					// The fields of an embedded pointer are missing when there is no such pointer.
					embedded, ok := types[typ(f.Type)].spec.Type.(*ast.StructType)
					if !ok { continue }
					for _, inner := range embedded.Fields.List {
						doc("  ", comment(inner.Doc, inner.Comment))
						fmt.Printf("  %s?: %s;\n", strings.Split(tag(inner).Get("json"), ",")[0], typ(inner.Type))
					}
					continue
				}
				if n == "" { n = f.Names[0].Name; if n[0] >= 'a' { continue } }
				doc("  ", comment(f.Doc, f.Comment))
				opt := ""
				if strings.Contains(j, "omitempty") { opt = "?" }
				t := typ(f.Type)
				if _, isPtr := f.Type.(*ast.StarExpr); isPtr && opt == "" { t += " | null" }
				if _, isArr := f.Type.(*ast.ArrayType); isArr && opt == "" { t += " | null" }
				if !regexp.MustCompile(`^[A-Za-z_]\w*$`).MatchString(n) { n = "'" + n + "'" }
				fmt.Printf("  %s%s: %s;\n", n, opt, t)
			}
			fmt.Print("}\n\n")
		})
	}
	for _, f := range out { f() }
	for u := range unknown { fmt.Fprintln(os.Stderr, "unknown external", u) }
}

func tag(f *ast.Field) reflect.StructTag {
	if f.Tag == nil { return "" }
	v, _ := strconv.Unquote(f.Tag.Value)
	return reflect.StructTag(v)
}
func fieldNames(st *ast.StructType) []string { return nil }
func hasTypeMeta(st *ast.StructType) bool {
	for _, f := range st.Fields.List {
		if s, ok := f.Type.(*ast.SelectorExpr); ok && len(f.Names) == 0 && s.Sel.Name == "TypeMeta" { return true }
	}
	return false
}
