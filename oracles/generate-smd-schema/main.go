// Writes assets/kubernetes-smd-schema.json.gz: the schemas of the built-in Kubernetes types that are compiled into
// Argo CD (gitops-engine/pkg/utils/kube/scheme/parser.go), in the file format of structured-merge-diff.
//
//	generate-smd-schema > assets/kubernetes-smd-schema.json.gz
package main

import (
	"compress/gzip"
	"encoding/json"
	"os"

	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube/scheme"
	yamlv2 "go.yaml.in/yaml/v2"
	"sigs.k8s.io/yaml"
)

// withoutUnions drops the only part of the schemas that no operation reads.
func withoutUnions(v any) any {
	switch v := v.(type) {
	case map[string]any:
		for key, item := range v {
			if key == "unions" {
				delete(v, key)
			} else {
				v[key] = withoutUnions(item)
			}
		}
	case []any:
		for i := range v {
			v[i] = withoutUnions(v[i])
		}
	}
	return v
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func main() {
	text := must(yamlv2.Marshal(scheme.StaticParser().Schema))
	var schema any
	if err := yaml.Unmarshal(text, &schema); err != nil {
		panic(err)
	}
	out := must(gzip.NewWriterLevel(os.Stdout, gzip.BestCompression))
	must(out.Write(must(json.Marshal(withoutUnions(schema)))))
	if err := out.Close(); err != nil {
		panic(err)
	}
}
