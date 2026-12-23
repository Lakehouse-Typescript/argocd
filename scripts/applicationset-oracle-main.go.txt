// The ApplicationSet code of Argo CD behind a line protocol: one call per line, one answer per line.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/sirupsen/logrus"

	"github.com/argoproj/argo-cd/v3/applicationset/controllers"
	"github.com/argoproj/argo-cd/v3/applicationset/utils"
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func init() {
	handlers["decode"] = func(p json.RawMessage) (any, error) {
		var set v1alpha1.ApplicationSet
		err := json.Unmarshal(p, &set)
		return set, err
	}
	handlers["render"] = func(p json.RawMessage) (any, error) {
		var in struct {
			Template   *v1alpha1.Application              `json:"template"`
			SyncPolicy *v1alpha1.ApplicationSetSyncPolicy `json:"syncPolicy"`
			Params     map[string]any                     `json:"params"`
			GoTemplate bool                               `json:"goTemplate"`
			Options    []string                           `json:"options"`
		}
		if err := json.Unmarshal(p, &in); err != nil {
			return nil, err
		}
		app, err := (&utils.Render{}).RenderTemplateParams(in.Template, in.SyncPolicy, in.Params, in.GoTemplate, in.Options)
		if err != nil {
			return nil, err
		}
		return app, nil
	}
	handlers["renderGenerator"] = func(p json.RawMessage) (any, error) {
		var in struct {
			Generator  *v1alpha1.ApplicationSetGenerator `json:"generator"`
			Params     map[string]any                    `json:"params"`
			GoTemplate bool                              `json:"goTemplate"`
			Options    []string                          `json:"options"`
		}
		if err := json.Unmarshal(p, &in); err != nil {
			return nil, err
		}
		generator, err := (&utils.Render{}).RenderGeneratorParams(in.Generator, in.Params, in.GoTemplate, in.Options)
		if err != nil {
			return nil, err
		}
		return v1alpha1.ApplicationSet{Spec: v1alpha1.ApplicationSetSpec{Generators: []v1alpha1.ApplicationSetGenerator{*generator}}}, nil
	}
	handlers["replace"] = func(p json.RawMessage) (any, error) {
		var in struct {
			Text       string         `json:"text"`
			Params     map[string]any `json:"params"`
			GoTemplate bool           `json:"goTemplate"`
			Options    []string       `json:"options"`
		}
		if err := json.Unmarshal(p, &in); err != nil {
			return nil, err
		}
		return (&utils.Render{}).Replace(in.Text, in.Params, in.GoTemplate, in.Options)
	}
	handlers["slug"] = func(p json.RawMessage) (any, error) {
		var text string
		_ = json.Unmarshal(p, &text)
		return slugOf(text), nil
	}
	handlers["invalidGenerators"] = func(p json.RawMessage) (any, error) {
		var set v1alpha1.ApplicationSet
		if err := json.Unmarshal(p, &set); err != nil {
			return nil, err
		}
		return nil, utils.CheckInvalidGenerators(&set)
	}
	handlers["requeueForApplication"] = func(p json.RawMessage) (any, error) {
		var in struct {
			Old, New    *v1alpha1.Application
			Progressive bool
		}
		if err := json.Unmarshal(p, &in); err != nil {
			return nil, err
		}
		return controllers.ZZShouldRequeueForApplication(in.Old, in.New, in.Progressive), nil
	}
	handlers["requeueForApplicationSet"] = func(p json.RawMessage) (any, error) {
		var in struct {
			Old, New    *v1alpha1.ApplicationSet
			Progressive bool
		}
		if err := json.Unmarshal(p, &in); err != nil {
			return nil, err
		}
		return controllers.ZZShouldRequeueForApplicationSet(in.Old, in.New, in.Progressive), nil
	}
	handlers["now"] = func(json.RawMessage) (any, error) { return time.Now().UTC().Format(time.RFC3339), nil }
}

func call(h handler, p json.RawMessage) (result any, err error) {
	defer func() {
		if r := recover(); r != nil {
			result, err = nil, fmt.Errorf("panic: %v", r)
		}
	}()
	return h(p)
}

func main() {
	if os.Getenv("DEBUG") == "" {
		logrus.SetOutput(io.Discard)
	}
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 1 {
			var req struct {
				Op string
				P  json.RawMessage
			}
			if e := json.Unmarshal(line, &req); e != nil {
				panic(e)
			}
			h := handlers[req.Op]
			if h == nil {
				panic("unknown op " + req.Op)
			}
			result, e := call(h, req.P)
			answer := map[string]any{"result": result}
			if e != nil {
				answer["error"] = e.Error()
			}
			if e := enc.Encode(answer); e != nil {
				panic(e)
			}
			if in.Buffered() == 0 {
				_ = out.Flush()
			}
		}
		if err != nil {
			break
		}
	}
	_ = out.Flush()
}
