// Oracle for the source hydrator and the commit server.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"

	log "github.com/sirupsen/logrus"

	"github.com/argoproj/argo-cd/v3/commitserver/apiclient"
	"github.com/argoproj/argo-cd/v3/commitserver/commit"
	appv1 "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	"github.com/argoproj/argo-cd/v3/util/hydrator"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func decode[T any](p json.RawMessage) T {
	var v T
	if err := json.Unmarshal(p, &v); err != nil {
		panic(err)
	}
	return v
}

func inRoot(f func(root *os.Root) error) error {
	dir, err := os.MkdirTemp("", "oracle-root-")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(dir)
	root, err := os.OpenRoot(dir)
	if err != nil {
		panic(err)
	}
	defer root.Close()
	return f(root)
}

func read(root *os.Root, name string) string {
	b, err := root.ReadFile(name)
	if err != nil {
		panic(err)
	}
	return string(b)
}

func init() {
	// The text of manifest.yaml.
	handlers["manifests"] = func(p json.RawMessage) (any, error) {
		var details []*apiclient.HydratedManifestDetails
		for _, m := range decode[[]string](p) {
			details = append(details, &apiclient.HydratedManifestDetails{ManifestJSON: m})
		}
		var text string
		err := inRoot(func(root *os.Root) error {
			if err := commit.OracleWriteManifests(root, "", details); err != nil {
				return err
			}
			text = read(root, commit.ManifestYaml)
			return nil
		})
		return text, err
	}
	// The metadata of a commit as hydrator.metadata, commit message and README.md.
	handlers["metadata"] = func(p json.RawMessage) (any, error) {
		q := decode[struct {
			RepoURL  string                  `json:"repoURL"`
			DrySha   string                  `json:"drySha"`
			Commit   *appv1.RevisionMetadata `json:"commit"`
			Commands []string                `json:"commands"`
			Message  string                  `json:"message"`
			Readme   string                  `json:"readme"`
		}](p)
		m, err := hydrator.GetCommitMetadata(q.RepoURL, q.DrySha, q.Commit)
		if err != nil {
			return nil, err
		}
		m.Commands = q.Commands
		result := map[string]any{}
		put := func(name string, text string, err error) {
			if err != nil {
				result[name+"Error"] = err.Error()
			} else {
				result[name] = text
			}
		}
		_ = inRoot(func(root *os.Root) error {
			if err := commit.OracleWriteMetadata(root, "", m); err != nil {
				put("file", "", err)
			} else {
				put("file", read(root, "hydrator.metadata"), nil)
			}
			if err := commit.OracleWriteReadme(root, "", m, q.Readme); err != nil {
				put("readme", "", err)
			} else {
				put("readme", read(root, "README.md"), nil)
			}
			return nil
		})
		message, err := hydrator.Render(q.Message, m)
		put("message", message, err)
		return result, nil
	}
	// Writes into a directory with links, like WriteForPaths does.
	handlers["root"] = func(p json.RawMessage) (any, error) {
		q := decode[struct {
			Entries []struct{ Path, Link, File string } `json:"entries"`
			Paths   []string                            `json:"paths"`
		}](p)
		dir, err := os.MkdirTemp("", "oracle-root-")
		if err != nil {
			panic(err)
		}
		defer os.RemoveAll(dir)
		for _, e := range q.Entries {
			path := filepath.Join(dir, e.Path)
			_ = os.MkdirAll(filepath.Dir(path), 0o755)
			switch {
			case e.Link != "":
				_ = os.Symlink(e.Link, path)
			case e.File != "":
				_ = os.WriteFile(path, []byte(e.File), 0o644)
			default:
				_ = os.MkdirAll(path, 0o755)
			}
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			panic(err)
		}
		defer root.Close()
		results := []string{}
		text := func(err error) string {
			if err == nil {
				return "ok"
			}
			return err.Error()
		}
		for _, path := range q.Paths {
			made := text(root.MkdirAll(path, 0o755))
			f, err := root.OpenFile(filepath.Join(path, "manifest.yaml"), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.ModePerm)
			if err == nil {
				_, _ = f.WriteString("new")
				_ = f.Close()
			}
			results = append(results, made, text(err))
		}
		return map[string]any{"results": results, "tree": tree(dir)}, nil
	}
}

func tree(dir string) []string {
	lines := []string{}
	_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil || path == dir {
			return nil
		}
		name, _ := filepath.Rel(dir, path)
		switch {
		case d.IsDir():
			lines = append(lines, name+"/")
		case d.Type()&os.ModeSymlink != 0:
			target, _ := os.Readlink(path)
			lines = append(lines, name+" -> "+target)
		default:
			b, _ := os.ReadFile(path)
			lines = append(lines, name+" = "+string(b))
		}
		return nil
	})
	sort.Strings(lines)
	return lines
}

func call(h handler, p json.RawMessage) (r any, err error) {
	defer func() {
		if x := recover(); x != nil {
			err = fmt.Errorf("panic: %v", x)
		}
	}()
	return h(p)
}

func main() {
	log.SetOutput(io.Discard)
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 1 {
			req := decode[struct {
				Op string          `json:"op"`
				P  json.RawMessage `json:"p"`
			}](line)
			resp := map[string]any{}
			if h, ok := handlers[req.Op]; !ok {
				resp["error"] = "no op " + req.Op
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
		}
		if err == io.EOF {
			return
		}
	}
}
