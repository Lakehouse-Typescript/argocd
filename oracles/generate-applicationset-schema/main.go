// Generates src/applicationset/schema-data.ts: the Go types of Application and ApplicationSet as data.
//
//	generate-applicationset-schema > src/applicationset/schema-data.ts
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"

	v1alpha1 "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
)

var structs = map[string]reflect.Type{}
var done = map[string][]string{}

func named(kind string, t reflect.Type) string {
	if t.PkgPath() == "" {
		return kind
	}
	return kind + ":" + t.String()
}

func prefix(t reflect.Type) string {
	if t.PkgPath() == "" {
		return ""
	}
	return "<" + t.String() + ">"
}

func typeExpr(t reflect.Type) string {
	switch t {
	case reflect.TypeOf(metav1.Time{}):
		return "time"
	case reflect.TypeOf(intstr.IntOrString{}):
		return "intOrString"
	case reflect.TypeOf(runtime.RawExtension{}), reflect.TypeOf(apiextensionsv1.JSON{}), reflect.TypeOf(metav1.FieldsV1{}):
		return "raw:" + t.String()
	}
	switch t.Kind() {
	case reflect.Pointer:
		return "*" + typeExpr(t.Elem())
	case reflect.String:
		return named("string", t)
	case reflect.Bool:
		return named("bool", t)
	case reflect.Int64, reflect.Int:
		return named(t.Kind().String(), t)
	case reflect.Slice:
		return prefix(t) + "[]" + typeExpr(t.Elem())
	case reflect.Map:
		return prefix(t) + "{}" + typeExpr(t.Elem())
	case reflect.Struct:
		marshaler := reflect.TypeOf((*json.Marshaler)(nil)).Elem()
		unmarshaler := reflect.TypeOf((*json.Unmarshaler)(nil)).Elem()
		if t.Implements(marshaler) || reflect.PointerTo(t).Implements(unmarshaler) {
			fmt.Fprintln(os.Stderr, "custom JSON:", t)
		}
		name := t.String()
		if _, ok := structs[name]; !ok {
			structs[name] = t
			if t == reflect.TypeOf(v1alpha1.ApplicationSourcePluginParameter{}) {
				// Its own MarshalJSON tells an empty map or list from a missing one.
				done[name] = []string{"name! string", "string *string", "map *{}string", "array *[]string"}
				return "@" + name
			}
			done[name] = fields(t)
		}
		return "@" + name
	}
	panic(fmt.Sprint("type ", t))
}

func fields(t reflect.Type) []string {
	var res []string
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() {
			continue
		}
		parts := strings.Split(f.Tag.Get("json"), ",")
		if parts[0] == "-" {
			continue
		}
		if parts[0] == "" && f.Anonymous {
			ft := f.Type
			if ft.Kind() == reflect.Pointer {
				ft = ft.Elem()
				fmt.Fprintln(os.Stderr, "embedded pointer:", t, f.Name)
			}
			res = append(res, fields(ft)...)
			continue
		}
		if parts[0] == "" {
			fmt.Fprintln(os.Stderr, "no JSON name:", t, f.Name)
			continue
		}
		flag := "!"
		for _, option := range parts[1:] {
			if option == "omitempty" {
				flag = ""
			} else if option == "omitzero" {
				flag = "?"
			}
		}
		res = append(res, parts[0]+flag+" "+typeExpr(f.Type))
	}
	return res
}

func main() {
	for _, value := range []any{v1alpha1.Application{}, v1alpha1.ApplicationSet{}, v1alpha1.NestedMatrixGenerator{}, v1alpha1.NestedMergeGenerator{}} {
		typeExpr(reflect.TypeOf(value))
	}
	names := make([]string, 0, len(done))
	for name := range done {
		names = append(names, name)
	}
	sort.Strings(names)
	fmt.Println("/**")
	fmt.Println(" * The structs of Application and ApplicationSet: for every Go type its fields in order, as `<JSON name> <type>`. A `!`")
	fmt.Println(" * after the name marks a field that Go always writes, a `?` one that it leaves out only when it is the zero value.")
	fmt.Println(" * In types, `*` is a pointer, `[]` a list, `{}` a map and `@` a struct; the name of a list or map type is in `<>`.")
	fmt.Println(" *")
	fmt.Println(" * Generated from Argo CD v3.6.7 by oracles/generate-applicationset-schema; do not edit.")
	fmt.Println(" */")
	fmt.Println("export const STRUCTS: Readonly<Record<string, readonly string[]>> = {")
	for _, name := range names {
		if len(done[name]) == 0 {
			fmt.Printf("  '%s': [],\n", name)
			continue
		}
		fmt.Printf("  '%s': [\n", name)
		for _, field := range done[name] {
			fmt.Printf("    '%s',\n", field)
		}
		fmt.Println("  ],")
	}
	fmt.Println("};")
}
