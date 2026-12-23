// Oracle for the application controller: comparison settings, state comparison.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"

	log "github.com/sirupsen/logrus"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	argodiff "github.com/argoproj/argo-cd/v3/util/argo/diff"
	"github.com/argoproj/argo-cd/v3/util/argo/normalizers"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func un(raw json.RawMessage) *unstructured.Unstructured {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	u := &unstructured.Unstructured{}
	if err := u.UnmarshalJSON(raw); err != nil {
		panic(err)
	}
	return u
}

type settings struct {
	Ignores        []v1alpha1.ResourceIgnoreDifferences
	Overrides      map[string]override
	Aggregated     bool
	LabelKey       string
	TrackingMethod string
}

// ResourceOverride has its own JSON form with YAML in strings; this is the plain one.
type override struct {
	IgnoreDifferences v1alpha1.OverrideIgnoreDiff
	KnownTypeFields   []v1alpha1.KnownTypeField
}

func (s settings) overrides() map[string]v1alpha1.ResourceOverride {
	r := map[string]v1alpha1.ResourceOverride{}
	for k, o := range s.Overrides {
		r[k] = v1alpha1.ResourceOverride{IgnoreDifferences: o.IgnoreDifferences, KnownTypeFields: o.KnownTypeFields}
	}
	return r
}

func (s settings) config() argodiff.DiffConfig {
	c, err := argodiff.NewDiffConfigBuilder().
		WithDiffSettings(s.Ignores, s.overrides(), s.Aggregated, normalizers.IgnoreNormalizerOpts{}).
		WithTracking(s.LabelKey, s.TrackingMethod).WithNoCache().Build()
	if err != nil {
		panic(err)
	}
	return c
}

func init() {
	handlers["selector"] = func(p json.RawMessage) (any, error) {
		var q struct {
			Text   string
			Object *metav1.LabelSelector
			Sets   []map[string]string
		}
		if err := json.Unmarshal(p, &q); err != nil {
			return nil, err
		}
		var sel labels.Selector
		var err error
		if q.Object != nil {
			sel, err = metav1.LabelSelectorAsSelector(q.Object)
		} else {
			sel, err = labels.Parse(q.Text)
		}
		if err != nil {
			return nil, err
		}
		m := []bool{}
		for _, s := range q.Sets {
			m = append(m, sel.Matches(labels.Set(s)))
		}
		return map[string]any{"text": sel.String(), "matches": m, "empty": sel.Empty()}, nil
	}
}

type pair struct{ Live, Target json.RawMessage }

func init() {
	handlers["normalize"] = func(p json.RawMessage) (any, error) {
		var q struct {
			Object json.RawMessage
			settings
		}
		if err := json.Unmarshal(p, &q); err != nil {
			return nil, err
		}
		ig, err := normalizers.NewIgnoreNormalizer(q.Ignores, q.overrides(), normalizers.IgnoreNormalizerOpts{})
		if err != nil {
			return nil, fmt.Errorf("create")
		}
		kt, err := normalizers.NewKnownTypesNormalizer(q.overrides())
		if err != nil {
			return nil, fmt.Errorf("create")
		}
		o := un(q.Object)
		if err := ig.Normalize(o); err != nil {
			return nil, fmt.Errorf("ignore")
		}
		if err := kt.Normalize(o); err != nil {
			return nil, fmt.Errorf("known")
		}
		return o.Object, nil
	}
	handlers["stateDiffs"] = func(p json.RawMessage) (any, error) {
		var q struct {
			Pairs []pair
			settings
		}
		if err := json.Unmarshal(p, &q); err != nil {
			return nil, err
		}
		var lives, targets []*unstructured.Unstructured
		for _, x := range q.Pairs {
			lives = append(lives, un(x.Live))
			targets = append(targets, un(x.Target))
		}
		res, err := argodiff.StateDiffs(context.Background(), lives, targets, q.config())
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, d := range res.Diffs {
			out = append(out, map[string]any{"modified": d.Modified, "live": json.RawMessage(d.NormalizedLive), "predicted": json.RawMessage(d.PredictedLive)})
		}
		return out, nil
	}
}

func main() {
	log.SetOutput(io.Discard)
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 1 {
			out.Write(answer(line))
			out.WriteByte('\n')
		}
		if err != nil {
			return
		}
	}
}

func answer(line []byte) (data []byte) {
	defer func() {
		if r := recover(); r != nil {
			data, _ = json.Marshal(map[string]any{"error": fmt.Sprint("panic: ", r)})
		}
	}()
	var call struct {
		Op     string          `json:"op"`
		Params json.RawMessage `json:"p"`
	}
	if err := json.Unmarshal(line, &call); err != nil {
		panic(err)
	}
	h, ok := handlers[call.Op]
	if !ok {
		panic("unknown op " + call.Op)
	}
	res, err := h(call.Params)
	if err != nil {
		data, _ = json.Marshal(map[string]any{"error": err.Error()})
		return data
	}
	data, err = json.Marshal(map[string]any{"result": res})
	if err != nil {
		panic(err)
	}
	return data
}
