package main

import (
	"strings"

	"github.com/gosimple/slug"
)

// As in applicationset/generators/pull_request.go.
func slugOf(branch string) string {
	slug.MaxLength = 50
	return slug.Make(strings.ReplaceAll(branch, "_", "-"))
}
