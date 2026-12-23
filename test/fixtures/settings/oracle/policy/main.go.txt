package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"time"

	log "github.com/sirupsen/logrus"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func args[T any](p json.RawMessage) T {
	var v T
	if err := json.Unmarshal(p, &v); err != nil {
		panic(fmt.Sprintf("bad arguments %s: %v", p, err))
	}
	return v
}

func call(h handler, p json.RawMessage) (r any, err error) {
	defer func() {
		if e := recover(); e != nil {
			err = fmt.Errorf("PANIC: %v", e)
		}
	}()
	return h(p)
}

func main() {
	log.SetOutput(io.Discard)
	time.Local = time.UTC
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
			if !ok {
				resp["error"] = "no op " + req.Op
			} else if r, e := call(h, req.P); e != nil {
				resp["error"] = e.Error()
				if r != nil {
					resp["result"] = r
				}
			} else {
				resp["result"] = r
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
