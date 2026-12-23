// Runs jq programs through gojq and records what they do.
//
//	go run . [-argo] < cases.jsonl > fixture.jsonl
//
// Each line is either {"i": input}, the input of the lines that follow, or [program, ...]. Everything after the
// program is ignored and written anew, so a fixture can be regenerated from itself. Output lines are
//
//	[program, [outputs]]                 the outputs as JSON texts
//	[program, [outputs], kind, message]  the same, ended by an error; kind is parse, compile, run or halt
//	[program, [outputs], "more"]         cut after 200 outputs
//
// Programs that run into the time limit are left out.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"math/big"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/itchyny/gojq"
)

const maxOutputs = 200

// normalize turns numbers into what the gojq command makes of them: int, *big.Int or float64.
func normalize(v any) any {
	switch v := v.(type) {
	case json.Number:
		s := v.String()
		if i, err := strconv.Atoi(s); err == nil {
			return i
		}
		if !strings.ContainsAny(s, ".eE") {
			if b, ok := new(big.Int).SetString(s, 10); ok {
				return b
			}
		}
		f, _ := v.Float64()
		return f
	case []any:
		for i := range v {
			v[i] = normalize(v[i])
		}
	case map[string]any:
		for k := range v {
			v[k] = normalize(v[k])
		}
	}
	return v
}

func decode(text []byte, argo bool) any {
	var input any
	dec := json.NewDecoder(bytes.NewReader(text))
	if !argo {
		dec.UseNumber()
	}
	if err := dec.Decode(&input); err != nil {
		panic(err)
	}
	if argo {
		// Argo CD unmarshals into interface values, so every number is a float64.
		return input
	}
	return normalize(input)
}

func run(program string, input any) (result []any, timedOut bool) {
	outputs := []string{}
	fail := func(kind string, err error) []any {
		return []any{program, outputs, kind, err.Error()}
	}
	query, err := gojq.Parse(program)
	if err != nil {
		return fail("parse", err), false
	}
	code, err := gojq.Compile(query)
	if err != nil {
		return fail("compile", err), false
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	iter := code.RunWithContext(ctx, input)
	for {
		v, ok := iter.Next()
		if !ok {
			return []any{program, outputs}, false
		}
		if err, ok := v.(error); ok {
			if errors.Is(err, context.DeadlineExceeded) {
				return nil, true
			}
			var halt *gojq.HaltError
			if errors.As(err, &halt) {
				return fail("halt", err), false
			}
			return fail("run", err), false
		}
		text, _ := gojq.Marshal(v)
		outputs = append(outputs, string(text))
		if len(outputs) == maxOutputs {
			return []any{program, outputs, "more"}, false
		}
	}
}

func main() {
	argo := flag.Bool("argo", false, "decode numbers the way Argo CD does")
	flag.Parse()
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(nil, 64<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	input := json.RawMessage("null")
	for in.Scan() {
		line := bytes.TrimSpace(in.Bytes())
		if len(line) == 0 {
			continue
		}
		if line[0] == '{' {
			var header struct{ I json.RawMessage }
			if err := json.Unmarshal(line, &header); err != nil {
				panic(err)
			}
			input = header.I
			out.Write(append(line, '\n'))
			continue
		}
		var fields []json.RawMessage
		var program string
		if err := json.Unmarshal(line, &fields); err != nil {
			panic(err)
		}
		if err := json.Unmarshal(fields[0], &program); err != nil {
			panic(err)
		}
		if result, timedOut := run(program, decode(input, *argo)); !timedOut {
			if err := enc.Encode(result); err != nil {
				panic(err)
			}
		}
	}
}
