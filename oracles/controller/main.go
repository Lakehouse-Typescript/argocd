// Oracle that runs the application controller of the original with fake clusters and repositories.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"sync"

	log "github.com/sirupsen/logrus"

	"github.com/argoproj/argo-cd/v3/controller"
	"github.com/argoproj/argo-cd/v3/controller/sharding"
)

type call struct {
	Op string
	P  json.RawMessage
}

func answer(c call) map[string]any {
	var r any
	var e error
	switch c.Op {
	case "compare":
		r, e = controller.OracleCompare(c.P)
	case "sync":
		r, e = controller.OracleSync(c.P)
	case "loop":
		r, e = controller.OracleLoop(c.P)
	case "shards":
		r, e = sharding.OracleShards(c.P)
	case "mapping":
		r, e = sharding.OracleMapping(c.P)
	case "keepIgnored":
		r, e = controller.OracleKeepIgnored(c.P)
	default:
		e = fmt.Errorf("unknown op %q", c.Op)
	}
	if e != nil {
		return map[string]any{"error": e.Error()}
	}
	return map[string]any{"result": r}
}

// Calls mostly wait for informers, so many run at the same time. Answers keep the order of the calls.
func main() {
	log.SetOutput(io.Discard)
	os.Setenv("ARGOCD_SYNC_WAVE_DELAY", "0")
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	var calls []call
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 1 {
			var c call
			if err := json.Unmarshal(line, &c); err != nil {
				panic(err)
			}
			calls = append(calls, c)
		}
		if err != nil {
			break
		}
	}
	answers := make([]map[string]any, len(calls))
	slots := make(chan struct{}, 24)
	var group sync.WaitGroup
	for i, c := range calls {
		slots <- struct{}{}
		group.Go(func() {
			defer func() { <-slots }()
			answers[i] = answer(c)
		})
	}
	group.Wait()
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	for _, a := range answers {
		_ = enc.Encode(a)
	}
}
