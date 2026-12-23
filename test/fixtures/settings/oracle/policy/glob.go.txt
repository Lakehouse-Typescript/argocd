package main

import (
	"encoding/json"
	"path/filepath"

	"github.com/argoproj/argo-cd/v3/util/glob"
	"github.com/dlclark/regexp2/v2"
)

func init() {
	handlers["globMatch"] = func(p json.RawMessage) (any, error) {
		a := args[struct{ Pattern, Text, Separators string }](p)
		return glob.MatchWithError(a.Pattern, a.Text, []rune(a.Separators)...)
	}
	handlers["globList"] = func(p json.RawMessage) (any, error) {
		a := args[struct {
			List       []string
			Item, Kind string
		}](p)
		return glob.MatchStringInList(a.List, a.Item, a.Kind), nil
	}
	handlers["pathMatch"] = func(p json.RawMessage) (any, error) {
		a := args[struct{ Pattern, Text string }](p)
		return filepath.Match(a.Pattern, a.Text)
	}
	handlers["regexMatch"] = func(p json.RawMessage) (any, error) {
		a := args[struct{ Pattern, Text string }](p)
		re, err := regexp2.Compile(a.Pattern)
		if err != nil {
			return nil, err
		}
		return re.MatchString(a.Text)
	}
}
