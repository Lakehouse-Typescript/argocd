// Records what the Go unit tests of the original call and get back.
//
// Writes an overlay for `go test -overlay`, in which every selected function logs its receiver, arguments and
// results as one JSON line to $RECORD_FILE. The sources themselves are not changed.
//
//	policy-record -out DIR -funcs REGEXP [-state EXPR] PACKAGE_DIR...
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const recorder = `package %s

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"sync"
	"time"
)

var recordLock sync.Mutex

type recordedCall struct {
	F     string            ` + "`json:\"f\"`" + `
	Now   int64             ` + "`json:\"now\"`" + `
	Recv  json.RawMessage   ` + "`json:\"recv,omitempty\"`" + `
	Args  []json.RawMessage ` + "`json:\"args\"`" + `
	After json.RawMessage   ` + "`json:\"after,omitempty\"`" + `
	Mutated []json.RawMessage ` + "`json:\"mutated,omitempty\"`" + `
	Results []json.RawMessage ` + "`json:\"results\"`" + `
}

func recordValue(v any) (out json.RawMessage) {
	defer func() {
		if recover() != nil {
			out = json.RawMessage("null")
		}
	}()
	switch t := v.(type) {
	case nil:
		return json.RawMessage("null")
	case context.Context:
		return json.RawMessage("null")
	case error:
		b, _ := json.Marshal(map[string]string{"error": t.Error()})
		return b
	}
	if s, ok := recordState(v); ok {
		b, _ := json.Marshal(s)
		return b
	}
	if k := reflect.TypeOf(v).Kind(); k == reflect.Func || k == reflect.Chan {
		return json.RawMessage("null")
	}
	b, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage("null")
	}
	return b
}

func recordBegin(f string, recv any, args ...any) *recordedCall {
	c := &recordedCall{F: f, Now: time.Now().UnixNano(), Args: []json.RawMessage{}}
	if recv != nil {
		c.Recv = recordValue(recv)
	}
	for _, a := range args {
		c.Args = append(c.Args, recordValue(a))
	}
	return c
}

func (c *recordedCall) end(recv any, args []any, results ...any) {
	if recv != nil {
		if after := recordValue(recv); string(after) != string(c.Recv) {
			c.After = after
		}
	}
	for i, a := range args {
		if after := recordValue(a); string(after) != string(c.Args[i]) {
			c.Mutated = make([]json.RawMessage, len(args))
			for j, b := range args {
				c.Mutated[j] = recordValue(b)
			}
			break
		}
	}
	for _, r := range results {
		c.Results = append(c.Results, recordValue(r))
	}
	line, err := json.Marshal(c)
	if err != nil {
		return
	}
	recordLock.Lock()
	defer recordLock.Unlock()
	file, err := os.OpenFile(os.Getenv("RECORD_FILE"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer file.Close()
	_, _ = file.Write(append(line, '\n'))
}
`

func text(fset *token.FileSet, node any) string {
	var b bytes.Buffer
	if err := printer.Fprint(&b, fset, node); err != nil {
		panic(err)
	}
	return b.String()
}

type edit struct {
	offset int
	insert string
}

func wrapper(fset *token.FileSet, fn *ast.FuncDecl, name string) string {
	var params, call, values []string
	i := 0
	for _, field := range fn.Type.Params.List {
		n := len(field.Names)
		if n == 0 {
			n = 1
		}
		for range n {
			arg := fmt.Sprintf("a%d", i)
			i++
			params = append(params, arg+" "+text(fset, field.Type))
			values = append(values, arg)
			if _, ok := field.Type.(*ast.Ellipsis); ok {
				arg += "..."
			}
			call = append(call, arg)
		}
	}
	var results, resultNames []string
	if fn.Type.Results != nil {
		for _, field := range fn.Type.Results.List {
			n := len(field.Names)
			if n == 0 {
				n = 1
			}
			for range n {
				r := fmt.Sprintf("r%d", len(results))
				results = append(results, r+" "+text(fset, field.Type))
				resultNames = append(resultNames, r)
			}
		}
	}
	recv, recvValue, prefix := "", "nil", ""
	if fn.Recv != nil {
		recv = "(recv " + text(fset, fn.Recv.List[0].Type) + ") "
		recvValue, prefix = "recv", "recv."
	}
	var b strings.Builder
	fmt.Fprintf(&b, "\nfunc %s%s(%s) (%s) {\n", recv, fn.Name.Name, strings.Join(params, ", "), strings.Join(results, ", "))
	fmt.Fprintf(&b, "\tcall := recordBegin(%q, %s)\n", name, strings.Join(append([]string{recvValue}, values...), ", "))
	assign := ""
	if len(resultNames) > 0 {
		assign = strings.Join(resultNames, ", ") + " = "
	}
	fmt.Fprintf(&b, "\t%s%s%sOriginal(%s)\n", assign, prefix, fn.Name.Name, strings.Join(call, ", "))
	fmt.Fprintf(&b, "\tcall.end(%s)\n\treturn\n}\n", strings.Join(append([]string{recvValue, "[]any{" + strings.Join(values, ", ") + "}"}, resultNames...), ", "))
	return b.String()
}

func receiver(fn *ast.FuncDecl) string {
	if fn.Recv == nil {
		return ""
	}
	t := fn.Recv.List[0].Type
	if star, ok := t.(*ast.StarExpr); ok {
		t = star.X
	}
	if id, ok := t.(*ast.Ident); ok {
		return id.Name + "."
	}
	return "?."
}

func main() {
	out := flag.String("out", "", "directory for the overlay")
	funcs := flag.String("funcs", "", "regular expression for functions, as Type.Method or Function")
	state := flag.String("state", "", "Go file with a function recordState(v any) (any, bool) for values that JSON cannot show")
	flag.Parse()
	wanted := regexp.MustCompile("^(?:" + *funcs + ")$")
	replace := map[string]string{}
	write := func(original, content string) {
		file := filepath.Join(*out, fmt.Sprintf("%d_%s", len(replace), filepath.Base(original)))
		if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
			panic(err)
		}
		replace[original] = file
	}
	for _, dir := range flag.Args() {
		files, _ := filepath.Glob(filepath.Join(dir, "*.go"))
		pkg, count := "", 0
		for _, path := range files {
			if strings.HasSuffix(path, "_test.go") || strings.Contains(path, "generated") {
				continue
			}
			source, err := os.ReadFile(path)
			if err != nil {
				panic(err)
			}
			fset := token.NewFileSet()
			parsed, err := parser.ParseFile(fset, path, source, parser.ParseComments)
			if err != nil {
				panic(err)
			}
			pkg = parsed.Name.Name
			var edits []edit
			tail := ""
			for _, decl := range parsed.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Type.TypeParams != nil || fn.Body == nil {
					continue
				}
				name := receiver(fn) + fn.Name.Name
				if !wanted.MatchString(name) {
					continue
				}
				edits = append(edits, edit{fset.Position(fn.Name.End()).Offset, "Original"})
				tail += wrapper(fset, fn, name)
				count++
			}
			if len(edits) == 0 {
				continue
			}
			content := string(source)
			for i := len(edits) - 1; i >= 0; i-- {
				content = content[:edits[i].offset] + edits[i].insert + content[edits[i].offset:]
			}
			write(path, content+tail)
		}
		if count == 0 {
			continue
		}
		write(filepath.Join(dir, "zz_record.go"), fmt.Sprintf(recorder, pkg))
		stateSource := "package " + pkg + "\n\nfunc recordState(any) (any, bool) { return nil, false }\n"
		if *state != "" {
			b, err := os.ReadFile(*state)
			if err != nil {
				panic(err)
			}
			stateSource = strings.Replace(string(b), "package main", "package "+pkg, 1)
		}
		write(filepath.Join(dir, "zz_record_state.go"), stateSource)
		fmt.Fprintf(os.Stderr, "%s: %d functions\n", dir, count)
	}
	b, _ := json.Marshal(map[string]any{"Replace": replace})
	if err := os.WriteFile(filepath.Join(*out, "overlay.json"), b, 0o644); err != nil {
		panic(err)
	}
}
