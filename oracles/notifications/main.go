// The notifications oracle: answers questions about the original notifications engine and controller.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"runtime/debug"

	log "github.com/sirupsen/logrus"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func call(h handler, p json.RawMessage) (r any, err error) {
	defer func() {
		if e := recover(); e != nil {
			if os.Getenv("TRACE") != "" {
				fmt.Fprintf(os.Stderr, "%v\n%s\n", e, debug.Stack())
			}
			err = fmt.Errorf("panic: %v", e)
		}
	}()
	return h(p)
}

var logs bytes.Buffer

type logLine struct {
	Level string `json:"level"`
	Msg   string `json:"msg"`
}

// takeLogs returns what was logged since the last call, without debug messages.
func takeLogs() []logLine {
	res := []logLine{}
	for _, line := range bytes.Split(logs.Bytes(), []byte("\n")) {
		var l logLine
		if len(line) > 0 && json.Unmarshal(line, &l) == nil {
			res = append(res, l)
		}
	}
	logs.Reset()
	return res
}

func main() {
	log.SetOutput(&logs)
	log.SetFormatter(&log.JSONFormatter{})
	startProxy()
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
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
			h, ok := handlers[req.Op]
			resp := map[string]any{}
			logs.Reset()
			if !ok {
				resp["error"] = "no op " + req.Op
			} else {
				r, e := call(h, req.P)
				if e != nil {
					resp["error"] = e.Error()
				}
				if r != nil {
					resp["result"] = r
				}
			}
			enc := json.NewEncoder(out)
			enc.SetEscapeHTML(false)
			if e := enc.Encode(resp); e != nil {
				fmt.Fprintf(out, "{\"error\":%q}\n", e.Error())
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
