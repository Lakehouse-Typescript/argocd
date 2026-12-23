// Oracle for src/smd, src/diff/server-side.ts and src/diff/managed-fields.ts: runs the original functions.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"
	"sync"
	"unsafe"

	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/diff"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube/scheme"
	openapi_v2 "github.com/google/gnostic-models/openapiv2"
	yamlv2 "go.yaml.in/yaml/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/managedfields"
	discovery "k8s.io/client-go/discovery"
	"k8s.io/klog/v2/textlogger"
	"k8s.io/kubectl/pkg/util/openapi"
	"sigs.k8s.io/structured-merge-diff/v6/fieldpath"
	smdschema "sigs.k8s.io/structured-merge-diff/v6/schema"
	"sigs.k8s.io/structured-merge-diff/v6/typed"
	"sigs.k8s.io/structured-merge-diff/v6/value"
	"sigs.k8s.io/yaml"

	argomf "github.com/argoproj/argo-cd/v3/util/argo/managedfields"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func into[T any](p json.RawMessage) T {
	var v T
	if err := json.Unmarshal(p, &v); err != nil {
		panic(err)
	}
	return v
}

// decode reads JSON like the Kubernetes decoder: whole numbers are int64.
func decode(raw json.RawMessage) any {
	u := &unstructured.Unstructured{}
	wrapped := []byte(`{"apiVersion":"v1","kind":"X","v":` + string(raw) + `}`)
	if err := u.UnmarshalJSON(wrapped); err != nil {
		panic(err)
	}
	return u.Object["v"]
}

func object(raw json.RawMessage) *unstructured.Unstructured {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	return &unstructured.Unstructured{Object: decode(raw).(map[string]any)}
}

func set(text string) (*fieldpath.Set, error) {
	s := &fieldpath.Set{}
	return s, s.FromJSON(strings.NewReader(text))
}

func text(s *fieldpath.Set) string {
	b, err := s.ToJSON()
	if err != nil {
		return "error: " + err.Error()
	}
	return string(b)
}

func caught(run func() error) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panic: %v", r)
		}
	}()
	return run()
}

// Current types, set by the `schema` and `openapi` calls.
var types *typed.Parser
var gvks *managedfields.GvkParser

type document struct {
	discovery.OpenAPISchemaInterface
	doc *openapi_v2.Document
}

func (d document) OpenAPISchema() (*openapi_v2.Document, error) { return d.doc, nil }

//go:linkname loadOpenAPISchema github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube.(*KubectlCmd).loadOpenAPISchema
func loadOpenAPISchema(k *kube.KubectlCmd, getter discovery.OpenAPISchemaInterface) (openapi.Resources, *managedfields.GvkParser, error)

//go:linkname gvkMap github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube/scheme.gvkMap
var gvkMap map[schema.GroupVersionKind]string

//go:linkname extractOnce github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube/scheme.extractOnce
var extractOnce sync.Once

func private(v any, name string) reflect.Value {
	f := reflect.ValueOf(v).Elem().FieldByName(name)
	return reflect.NewAt(f.Type(), unsafe.Pointer(f.UnsafeAddr())).Elem()
}

func ptr[T any](v T) *T { return &v }

func typeOf(name string, gvk *schema.GroupVersionKind, resolve bool) *typed.ParseableType {
	switch {
	case resolve:
		return scheme.ResolveParseableType(*gvk, gvks)
	case gvk != nil:
		return gvks.Type(*gvk)
	case name == "":
		return &typed.DeducedParseableType
	default:
		return ptr(types.Type(name))
	}
}

type dryRunner struct {
	answer string
	fail   string
	sent   any
}

func (r *dryRunner) Run(_ context.Context, obj *unstructured.Unstructured, manager string) (string, error) {
	r.sent = map[string]any{"config": obj.DeepCopy().Object, "manager": manager}
	if r.fail != "" {
		return "", errors.New(r.fail)
	}
	return r.answer, nil
}

type removeField struct{ path []string }

func (n removeField) Normalize(un *unstructured.Unstructured) error {
	unstructured.RemoveNestedField(un.Object, n.path...)
	return nil
}

func init() {
	// Parses and prints a set, and combines it with another one.
	handlers["sets"] = func(p json.RawMessage) (any, error) {
		in := into[struct{ A, B string }](p)
		a, err := set(in.A)
		if err != nil {
			return nil, err
		}
		b, err := set(in.B)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"print": text(a), "text": a.String(), "empty": a.Empty(), "size": a.Size(), "equals": a.Equals(b),
			"union": text(a.Union(b)), "intersection": text(a.Intersection(b)), "difference": text(a.Difference(b)),
			"recursiveDifference": text(a.RecursiveDifference(b)),
		}, nil
	}
	// Orders and prints values.
	handlers["values"] = func(p json.RawMessage) (any, error) {
		var vs []value.Value
		for _, raw := range into[[]json.RawMessage](p) {
			vs = append(vs, value.NewValueInterface(decode(raw)))
		}
		order := [][]int{}
		texts := []string{}
		for _, a := range vs {
			row := []int{}
			for _, b := range vs {
				if (value.Compare(a, b) == 0) != value.Equals(a, b) {
					panic("Compare and Equals disagree")
				}
				row = append(row, value.Compare(a, b))
			}
			order = append(order, row)
			texts = append(texts, value.ToString(a))
		}
		return map[string]any{"order": order, "texts": texts}, nil
	}
	handlers["schema"] = func(p json.RawMessage) (any, error) {
		if in := into[string](p); in == "static" {
			types = scheme.StaticParser()
		} else {
			parser, err := typed.NewParser(typed.YAMLObject(in))
			if err != nil {
				return nil, err
			}
			types = parser
		}
		return nil, nil
	}
	// Builds the types from an OpenAPI document, given as text or (starting with @) as a file.
	handlers["openapi"] = func(p json.RawMessage) (any, error) {
		in := into[string](p)
		data := []byte(in)
		if strings.HasPrefix(in, "@") {
			var err error
			if data, err = os.ReadFile(in[1:]); err != nil {
				return nil, err
			}
		}
		doc, err := openapi_v2.ParseDocument(data)
		if err != nil {
			return nil, err
		}
		_, parser, err := loadOpenAPISchema(&kube.KubectlCmd{Log: textlogger.NewLogger(textlogger.NewConfig(textlogger.Output(io.Discard)))}, document{doc: doc})
		if err != nil {
			return nil, err
		}
		gvks = parser
		names := map[string]string{}
		for gvk, name := range private(gvks, "gvks").Interface().(map[schema.GroupVersionKind]string) {
			names[gvk.Group+"/"+gvk.Version+"/"+gvk.Kind] = name
		}
		types = ptr(private(gvks, "parser").Interface().(typed.Parser))
		// The original keeps the names of the first document for the life of the process.
		extractOnce = sync.Once{}
		return names, nil
	}
	handlers["dumpSchema"] = func(json.RawMessage) (any, error) {
		return dump(&types.Schema)
	}
	handlers["typed"] = func(p json.RawMessage) (any, error) {
		in := into[struct {
			Type            string
			Gvk             *schema.GroupVersionKind
			Resolve         bool
			Lhs, Rhs        json.RawMessage
			Remove          string
			AllowDuplicates bool
		}](p)
		pt := typeOf(in.Type, in.Gvk, in.Resolve)
		if pt == nil {
			return nil, errors.New("no type")
		}
		opts := []typed.ValidationOptions{}
		if in.AllowDuplicates {
			opts = append(opts, typed.AllowDuplicates)
		}
		lhs, err := pt.FromUnstructured(decode(in.Lhs), opts...)
		if err != nil {
			return nil, err
		}
		out := map[string]any{}
		step := func(name string, run func() (any, error)) {
			err := caught(func() error {
				r, err := run()
				if err == nil {
					out[name] = r
				}
				return err
			})
			if err != nil {
				out[name] = map[string]any{"error": err.Error()}
			}
		}
		step("fields", func() (any, error) {
			s, err := lhs.ToFieldSet()
			if err != nil {
				return nil, err
			}
			return text(s), nil
		})
		if in.Remove != "" {
			s, err := set(in.Remove)
			if err != nil {
				return nil, err
			}
			step("without", func() (any, error) { return lhs.RemoveItems(s).AsValue().Unstructured(), nil })
		}
		if len(in.Rhs) == 0 {
			return out, nil
		}
		rhs, err := pt.FromUnstructured(decode(in.Rhs), opts...)
		if err != nil {
			out["rhs"] = map[string]any{"error": err.Error()}
			return out, nil
		}
		step("compare", func() (any, error) {
			c, err := lhs.Compare(rhs)
			if err != nil {
				return nil, err
			}
			return map[string]string{"added": text(c.Added), "modified": text(c.Modified), "removed": text(c.Removed)}, nil
		})
		step("merge", func() (any, error) {
			m, err := lhs.Merge(rhs)
			if err != nil {
				return nil, err
			}
			return m.AsValue().Unstructured(), nil
		})
		return out, nil
	}
	handlers["serverSideDiff"] = func(p json.RawMessage) (any, error) {
		in := into[struct {
			Config, Live, Predicted json.RawMessage
			Manager, Fail           string
			KeepMutations           bool
			Remove                  []string
		}](p)
		runner := &dryRunner{answer: string(in.Predicted), fail: in.Fail}
		opts := []diff.Option{
			diff.WithServerSideDiff(true), diff.WithServerSideDryRunner(runner), diff.WithManager(in.Manager),
			diff.WithGVKParser(gvks), diff.WithIgnoreMutationWebhook(!in.KeepMutations),
			diff.WithLogr(textlogger.NewLogger(textlogger.NewConfig(textlogger.Output(io.Discard)))),
		}
		if len(in.Remove) > 0 {
			opts = append(opts, diff.WithNormalizer(removeField{in.Remove}))
		}
		r, err := diff.Diff(context.Background(), object(in.Config), object(in.Live), opts...)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"modified": r.Modified, "live": json.RawMessage(r.NormalizedLive), "predicted": json.RawMessage(r.PredictedLive),
			"sent": runner.sent,
		}, nil
	}
	handlers["normalizeManagedFields"] = func(p json.RawMessage) (any, error) {
		in := into[struct {
			Live, Config json.RawMessage
			Managers     []string
			Type         string
			Gvk          *schema.GroupVersionKind
			Deduced      bool
		}](p)
		var pt *typed.ParseableType
		if !in.Deduced {
			pt = typeOf(in.Type, in.Gvk, in.Gvk != nil)
		}
		live, config, err := argomf.Normalize(object(in.Live), object(in.Config), in.Managers, pt)
		if err != nil || live == nil {
			return nil, err
		}
		return map[string]any{"live": live.Object, "config": config.Object}, nil
	}
}

// dump prints a schema without the parts that are not used.
func dump(s *smdschema.Schema) (any, error) {
	y, err := yamlv2.Marshal(s)
	if err != nil {
		return nil, err
	}
	j, err := yaml.YAMLToJSON(y)
	return json.RawMessage(j), err
}

func call(h handler, p json.RawMessage) (r any, err error) {
	err = caught(func() error {
		var e error
		r, e = h(p)
		return e
	})
	return r, err
}

func main() {
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for {
		line, err := in.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			req := into[struct {
				Op string
				P  json.RawMessage
			}](line)
			resp := map[string]any{}
			if h, ok := handlers[req.Op]; !ok {
				panic("no op " + req.Op)
			} else if r, e := call(h, req.P); e != nil {
				resp["error"] = e.Error()
			} else {
				resp["result"] = r
			}
			enc := json.NewEncoder(out)
			enc.SetEscapeHTML(false)
			if e := enc.Encode(resp); e != nil {
				panic(e)
			}
			if in.Buffered() == 0 {
				out.Flush()
			}
		}
		if err == io.EOF {
			return
		}
	}
}
