// Oracle for the application side of the API server: webhooks, deep links, logs.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/sirupsen/logrus"
)

type handler func(p json.RawMessage) (any, error)

var handlers = map[string]handler{}

func on[T any](name string, f func(p T) (any, error)) {
	handlers[name] = func(p json.RawMessage) (any, error) {
		var v T
		if err := json.Unmarshal(p, &v); err != nil {
			panic(err)
		}
		return f(v)
	}
}

func call(op string, p json.RawMessage) (result any, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panic: %v", r)
		}
	}()
	h, ok := handlers[op]
	if !ok {
		return nil, fmt.Errorf("unknown op %s", op)
	}
	return h(p)
}

func main() {
	if os.Getenv("DEBUG") == "" {
		logrus.SetOutput(io.Discard)
	}
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 1 {
			var c struct {
				Op string          `json:"op"`
				P  json.RawMessage `json:"p"`
			}
			if e := json.Unmarshal(line, &c); e != nil {
				panic(e)
			}
			answer := map[string]any{}
			result, e := call(c.Op, c.P)
			if e != nil {
				answer["error"] = e.Error()
			}
			if result != nil {
				answer["result"] = result
			}
			b, e := json.Marshal(answer)
			if e != nil {
				panic(e)
			}
			out.Write(b)
			out.WriteByte('\n')
			out.Flush()
		}
		if err != nil {
			return
		}
	}
}
