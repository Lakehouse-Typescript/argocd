package main

import (
	"bytes"
	"encoding/json"

	jsonpatch "github.com/evanphx/json-patch"
)

func init() {
	on("patch", func(p struct{ Document, Patch, Type string }) (any, error) {
		var out []byte
		if p.Type == "merge" {
			merged, err := jsonpatch.MergePatch([]byte(p.Document), []byte(p.Patch))
			if err != nil {
				return nil, err
			}
			out = merged
		} else {
			patch, err := jsonpatch.DecodePatch([]byte(p.Patch))
			if err != nil {
				return nil, err
			}
			applied, err := patch.Apply([]byte(p.Document))
			if err != nil {
				return nil, err
			}
			out = applied
		}
		var result any
		decoder := json.NewDecoder(bytes.NewReader(out))
		decoder.UseNumber()
		if err := decoder.Decode(&result); err != nil {
			return nil, err
		}
		return result, nil
	})
}
