package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"

	jsonpatch "github.com/evanphx/json-patch"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/diff"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/health"
	jsonutil "github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/json"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube/scheme"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/jsonmergepatch"
	"k8s.io/apimachinery/pkg/util/strategicpatch"
	"sigs.k8s.io/yaml"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func str(p json.RawMessage) string { var s string; _ = json.Unmarshal(p, &s); return s }

func un(raw json.RawMessage) *unstructured.Unstructured {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	u := &unstructured.Unstructured{}
	if err := json.Unmarshal(raw, &u.Object); err != nil {
		panic(err)
	}
	// numbers as int64 like the k8s json decoder
	u2 := &unstructured.Unstructured{}
	if err := u2.UnmarshalJSON(raw); err == nil {
		return u2
	}
	return u
}

func remarshal(obj *unstructured.Unstructured) *unstructured.Unstructured {
	data, _ := json.Marshal(obj)
	item, err := scheme.Scheme.New(obj.GroupVersionKind())
	if err != nil {
		return obj
	}
	target := reflect.New(reflect.TypeOf(item).Elem()).Interface()
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&target); err != nil {
		return obj
	}
	body, err := runtime.DefaultUnstructuredConverter.ToUnstructured(target)
	if err != nil {
		return obj
	}
	return &unstructured.Unstructured{Object: jsonutil.RemoveMapFields(obj.Object, body)}
}

func init() {
	handlers["yamlToJSON"] = func(p json.RawMessage) (any, error) {
		b, err := yaml.YAMLToJSON([]byte(str(p)))
		return string(b), err
	}
	handlers["splitYAML"] = func(p json.RawMessage) (any, error) {
		o, err := kube.SplitYAMLToString([]byte(str(p)))
		return o, err
	}
	handlers["jsonToYAML"] = func(p json.RawMessage) (any, error) {
		var v any
		_ = json.Unmarshal(p, &v)
		b, err := yaml.Marshal(v)
		return string(b), err
	}
	handlers["goJSON"] = func(p json.RawMessage) (any, error) {
		var v any
		_ = json.Unmarshal(p, &v)
		b, err := json.Marshal(v)
		return string(b), err
	}
	handlers["remarshal"] = func(p json.RawMessage) (any, error) { return remarshal(un(p)).Object, nil }
	handlers["defaults"] = func(p json.RawMessage) (any, error) {
		u := un(p)
		item, err := scheme.Scheme.New(u.GroupVersionKind())
		if err != nil {
			return nil, err
		}
		if err := json.Unmarshal(p, item); err != nil {
			return nil, err
		}
		before, _ := json.Marshal(item)
		scheme.Scheme.Default(item)
		after, _ := json.Marshal(item)
		return map[string]any{"before": json.RawMessage(before), "after": json.RawMessage(after)}, nil
	}
	handlers["threeWay"] = func(p json.RawMessage) (any, error) {
		var a struct{ Original, Modified, Current json.RawMessage }
		_ = json.Unmarshal(p, &a)
		u := un(a.Modified)
		item, err := scheme.Scheme.New(u.GroupVersionKind())
		if err != nil {
			b, err := jsonmergepatch.CreateThreeWayJSONMergePatch(a.Original, a.Modified, a.Current)
			if err != nil {
				return nil, err
			}
			r, err := jsonpatch.MergePatch(a.Current, b)
			return map[string]any{"patch": json.RawMessage(b), "result": json.RawMessage(r)}, err
		}
		meta, err := strategicpatch.NewPatchMetaFromStruct(item)
		if err != nil {
			return nil, err
		}
		b, err := strategicpatch.CreateThreeWayMergePatch(a.Original, a.Modified, a.Current, meta, true)
		if err != nil {
			return nil, err
		}
		r, err := strategicpatch.StrategicMergePatch(a.Current, b, item)
		if err != nil {
			return nil, err
		}
		return map[string]any{"patch": json.RawMessage(b), "result": json.RawMessage(r)}, nil
	}
	handlers["diff"] = func(p json.RawMessage) (any, error) {
		var a struct {
			Config, Live          json.RawMessage
			IgnoreAggregatedRoles bool
		}
		_ = json.Unmarshal(p, &a)
		r, err := diff.Diff(nil, un(a.Config), un(a.Live), diff.IgnoreAggregatedRoles(a.IgnoreAggregatedRoles))
		if err != nil {
			return nil, err
		}
		return map[string]any{"modified": r.Modified, "normalizedLive": json.RawMessage(r.NormalizedLive), "predictedLive": json.RawMessage(r.PredictedLive)}, nil
	}
	handlers["hideSecret"] = func(p json.RawMessage) (any, error) {
		var a struct{ Target, Live json.RawMessage; Annotations map[string]bool }
		_ = json.Unmarshal(p, &a)
		t, l, err := diff.HideSecretData(un(a.Target), un(a.Live), a.Annotations)
		if err != nil {
			return nil, err
		}
		o := func(u *unstructured.Unstructured) any { if u == nil { return nil }; return u.Object }
		return map[string]any{"target": o(t), "live": o(l)}, nil
	}
	handlers["health"] = func(p json.RawMessage) (any, error) {
		h, err := health.GetResourceHealth(un(p), nil)
		return h, err
	}
	handlers["quantity"] = func(p json.RawMessage) (any, error) {
		q, err := resource.ParseQuantity(str(p))
		if err != nil {
			return nil, err
		}
		return map[string]any{"s": q.String(), "f": q.AsApproximateFloat64(), "v": q.Value(), "m": q.MilliValue()}, nil
	}
}

func call(h handler, p json.RawMessage) (res any, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panic: %v", r)
		}
	}()
	return h(p)
}

func main() {
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 1 {
			var req struct {
				Op string          `json:"op"`
				P  json.RawMessage `json:"p"`
			}
			if e := json.Unmarshal(line, &req); e != nil {
				panic(e)
			}
			h, ok := handlers[req.Op]
			resp := map[string]any{}
			if !ok {
				resp["error"] = "no op " + req.Op
			} else if r, e := call(h, req.P); e != nil {
				resp["error"] = e.Error()
				resp["result"] = r
			} else {
				resp["result"] = r
			}
			enc := json.NewEncoder(out)
			enc.SetEscapeHTML(false)
			if e := enc.Encode(resp); e != nil {
				fmt.Fprintf(out, "{\"error\":%q}\n", e.Error())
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
