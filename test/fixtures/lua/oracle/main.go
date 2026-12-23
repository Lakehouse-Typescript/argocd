// Oracle: runs Lua programs through the real gopher-lua set up exactly like Argo CD's util/lua, and Argo-level calls
// through util/lua itself. Reads a JSON array of requests from stdin and writes a JSON array of results to stdout.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"sort"
	"strconv"
	"time"

	applicationpkg "github.com/argoproj/argo-cd/v3/pkg/apiclient/application"
	appv1 "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	argolua "github.com/argoproj/argo-cd/v3/util/lua"
	lua "github.com/yuin/gopher-lua"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

type request struct {
	Name      string          `json:"name"`
	Kind      string          `json:"kind"` // raw (default), health, action, discovery, healthScript, resourceHealth
	Script    string          `json:"script"`
	Scripts   []string        `json:"scripts"`
	OpenLibs  bool            `json:"openLibs"`
	Obj       json.RawMessage `json:"obj"`
	Params    [][2]string     `json:"params"`
	Overrides json.RawMessage `json:"overrides"`
	Action    string          `json:"action"`
}

type response struct {
	Name   string  `json:"name"`
	Error  *string `json:"error,omitempty"`
	Result any     `json:"result,omitempty"`
}

func latin1(s string) string {
	r := make([]rune, len(s))
	for i := 0; i < len(s); i++ {
		r[i] = rune(s[i])
	}
	return string(r)
}

func dump(v lua.LValue, depth int) any {
	switch t := v.(type) {
	case *lua.LNilType:
		return nil
	case lua.LBool:
		return bool(t)
	case lua.LString:
		return latin1(string(t))
	case lua.LNumber:
		f := float64(t)
		if math.IsNaN(f) || math.IsInf(f, 0) || (f == 0 && math.Signbit(f)) {
			return map[string]any{"num": strconv.FormatFloat(f, 'g', -1, 64)}
		}
		return f
	case *lua.LTable:
		if depth > 6 {
			return map[string]any{"type": "table"}
		}
		entries := []any{}
		k, val := t.Next(lua.LNil)
		for k != lua.LNil {
			entries = append(entries, []any{dump(k, depth+1), dump(val, depth+1)})
			k, val = t.Next(k)
		}
		return map[string]any{"table": entries, "len": t.Len()}
	}
	return map[string]any{"type": v.Type().String()}
}

func getObj(raw json.RawMessage) *unstructured.Unstructured {
	obj := map[string]any{}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &obj); err != nil {
			panic(err)
		}
	}
	return &unstructured.Unstructured{Object: obj}
}

func decodeValue(l *lua.LState, value any) lua.LValue {
	switch c := value.(type) {
	case bool:
		return lua.LBool(c)
	case float64:
		return lua.LNumber(c)
	case string:
		return lua.LString(c)
	case []any:
		arr := l.CreateTable(len(c), 0)
		for _, i := range c {
			arr.Append(decodeValue(l, i))
		}
		return arr
	case map[string]any:
		// sorted, so that the fixtures are stable (the original iterates in random order)
		keys := make([]string, 0, len(c))
		for k := range c {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		tbl := l.CreateTable(0, len(c))
		for _, k := range keys {
			tbl.RawSetH(lua.LString(k), decodeValue(l, c[k]))
		}
		return tbl
	}
	return lua.LNil
}

func raw(req request) (res any, err error) {
	l := lua.NewState(lua.Options{SkipOpenLibs: !req.OpenLibs})
	defer l.Close()
	for _, pair := range []struct {
		n string
		f lua.LGFunction
	}{
		{lua.LoadLibName, lua.OpenPackage},
		{lua.BaseLibName, lua.OpenBase},
		{lua.TabLibName, lua.OpenTable},
		{lua.OsLibName, argolua.OpenSafeOs},
	} {
		if err := l.CallByParam(lua.P{Fn: l.NewFunction(pair.f), NRet: 0, Protect: true}, lua.LString(pair.n)); err != nil {
			panic(err)
		}
	}
	l.PreloadModule(lua.OsLibName, argolua.SafeOsLoader)
	ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
	defer cancel()
	l.SetContext(ctx)
	l.SetGlobal("actionParams", l.CreateTable(0, 0))
	l.SetGlobal("obj", decodeValue(l, getObj(req.Obj).Object))
	fn, err := l.LoadString(req.Script)
	base := l.GetTop()
	if err == nil {
		l.Push(fn)
		err = l.PCall(0, lua.MultRet, nil)
	}
	if apiErr, ok := errors.AsType[*lua.ApiError](err); ok {
		if apiErr.Type == lua.ApiErrorRun {
			apiErr.StackTrace = ""
			err = apiErr
		}
	}
	if err != nil {
		return nil, err
	}
	out := []any{}
	for i := base + 1; i <= l.GetTop(); i++ {
		out = append(out, dump(l.Get(i), 0))
	}
	return out, nil
}

func run(req request) (res any, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("GOPANIC %v", r)
		}
	}()
	if req.Kind == "" || req.Kind == "raw" {
		return raw(req)
	}
	overrides := map[string]appv1.ResourceOverride{}
	if len(req.Overrides) > 0 {
		if err := json.Unmarshal(req.Overrides, &overrides); err != nil {
			return nil, err
		}
	}
	vm := argolua.VM{UseOpenLibs: req.OpenLibs, ResourceOverrides: overrides}
	obj := getObj(req.Obj)
	switch req.Kind {
	case "health":
		return vm.ExecuteHealthLua(obj, req.Script)
	case "resourceHealth":
		return argolua.ResourceHealthOverrides(overrides).GetResourceHealth(obj)
	case "healthScript":
		s, open, err := vm.GetHealthScript(obj)
		return map[string]any{"script": s, "useOpenLibs": open}, err
	case "actionScript":
		return vm.GetResourceAction(obj, req.Action)
	case "discoveryScripts":
		return vm.GetResourceActionDiscovery(obj)
	case "action":
		params := []*applicationpkg.ResourceActionParameters{}
		for _, p := range req.Params {
			params = append(params, &applicationpkg.ResourceActionParameters{Name: &p[0], Value: &p[1]})
		}
		impacted, err := vm.ExecuteResourceAction(obj, req.Script, params)
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, r := range impacted {
			var o any
			if r.UnstructuredObj != nil {
				o = r.UnstructuredObj.Object
			}
			out = append(out, map[string]any{"operation": string(r.K8SOperation), "resource": o})
		}
		return out, nil
	case "discovery":
		scripts := req.Scripts
		actions, err := vm.ExecuteResourceActionDiscovery(obj, scripts)
		if err != nil {
			return nil, err
		}
		sort.Slice(actions, func(i, j int) bool { return actions[i].Name < actions[j].Name })
		return actions, nil
	}
	return nil, fmt.Errorf("unknown kind %s", req.Kind)
}

func main() {
	var reqs []request
	if err := json.NewDecoder(os.Stdin).Decode(&reqs); err != nil {
		panic(err)
	}
	out := make([]response, 0, len(reqs))
	for _, r := range reqs {
		res, err := run(r)
		resp := response{Name: r.Name, Result: res}
		if err != nil {
			s := latin1(err.Error())
			resp.Error = &s
			resp.Result = nil
		}
		out = append(out, resp)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		panic(err)
	}
}
