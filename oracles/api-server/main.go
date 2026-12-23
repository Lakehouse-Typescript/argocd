// Oracle for the API server: the original's functions behind JSON lines on standard input.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/util/argo"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{
	"specDifference": specDifference,
	"goNames":        goNames,
}

func decode[T any](p json.RawMessage) T {
	var value T
	if err := json.Unmarshal(p, &value); err != nil {
		panic(err)
	}
	return value
}

var specs = map[string]reflect.Type{
	"v1alpha1.Repository":     reflect.TypeOf(v1alpha1.Repository{}),
	"v1alpha1.RepoCreds":      reflect.TypeOf(v1alpha1.RepoCreds{}),
	"v1alpha1.Cluster":        reflect.TypeOf(v1alpha1.Cluster{}),
	"v1alpha1.AppProjectSpec": reflect.TypeOf(v1alpha1.AppProjectSpec{}),
}

// specDifference runs argo.GenerateSpecIsDifferentErrorMessage.
func specDifference(p json.RawMessage) (any, error) {
	q := decode[struct {
		Entity, Type string
		A, B         json.RawMessage
	}](p)
	read := func(raw json.RawMessage) any {
		value := reflect.New(specs[q.Type]).Interface()
		if err := json.Unmarshal(raw, value); err != nil {
			panic(err)
		}
		return value
	}
	return argo.GenerateSpecIsDifferentErrorMessage(q.Entity, read(q.A), read(q.B)), nil
}

// goNames lists the fields whose Go names are not their JSON names with a capital letter.
func goNames(json.RawMessage) (any, error) {
	names := map[string]map[string]string{}
	var visit func(t reflect.Type)
	visit = func(t reflect.Type) {
		switch t.Kind() {
		case reflect.Ptr, reflect.Slice, reflect.Map:
			visit(t.Elem())
			return
		case reflect.Struct:
		default:
			return
		}
		id := t.Name()
		if _, ok := names[id]; ok {
			return
		}
		names[id] = map[string]string{}
		for i := range t.NumField() {
			field := t.Field(i)
			jsonName := strings.Split(field.Tag.Get("json"), ",")[0]
			if jsonName == "" || strings.ToUpper(jsonName[:1])+jsonName[1:] != field.Name {
				names[id][jsonName] = field.Name
			}
			visit(field.Type)
		}
	}
	for _, t := range specs {
		visit(t)
	}
	return names, nil
}

func call(h handler, p json.RawMessage) (result any, err error) {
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
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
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
			resp := map[string]any{}
			if h, ok := handlers[req.Op]; !ok {
				resp["error"] = "no op " + req.Op
			} else if r, e := call(h, req.P); e != nil {
				resp["error"] = e.Error()
			} else {
				resp["result"] = r
			}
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
