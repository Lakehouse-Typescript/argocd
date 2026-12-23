// Command exprfix runs expressions with the real expr-lang and prints what they give.
//
//	exprfix envs.json <cases.jsonl >fixture.jsonl
//
// Each input line is [environment, expression]. Each output line repeats it and adds the result (see describe) or
// {"error": message} of expr.Compile and expr.Run, and then that of expr.Eval, if it is different.
// Expressions whose result changes from run to run are dropped.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/expr-lang/expr"
	"github.com/expr-lang/expr/vm"
)

// describe writes a value with its Go type: 1 is an int, float64(1) a float.
func describe(value any) string {
	switch v := value.(type) {
	case nil:
		return "nil"
	case bool:
		return strconv.FormatBool(v)
	case int:
		return strconv.Itoa(v)
	case string:
		b := new(strings.Builder)
		encoder := json.NewEncoder(b)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(v); err != nil {
			panic(err)
		}
		return strings.TrimSuffix(b.String(), "\n")
	case time.Time:
		return "time.Time(" + v.Format("2006-01-02 15:04:05.999999999 -0700 MST") + ")"
	}
	v := reflect.ValueOf(value)
	switch v.Kind() {
	case reflect.Func:
		return "func"
	case reflect.Slice, reflect.Array:
		if v.Kind() == reflect.Slice && v.IsNil() {
			return fmt.Sprintf("%T(nil)", value)
		}
		parts := make([]string, v.Len())
		for i := range parts {
			parts[i] = describe(v.Index(i).Interface())
		}
		return strings.TrimPrefix(fmt.Sprintf("%T", value), "[]interface {}") + "[" + strings.Join(parts, ", ") + "]"
	case reflect.Map:
		parts := make([]string, 0, v.Len())
		for _, key := range v.MapKeys() {
			parts = append(parts, describe(key.Interface())+": "+describe(v.MapIndex(key).Interface()))
		}
		sort.Strings(parts)
		return strings.TrimPrefix(fmt.Sprintf("%T", value), "map[string]interface {}") + "{" + strings.Join(parts, ", ") + "}"
	}
	return fmt.Sprintf("%T(%v)", value, value)
}

// functions are available in every environment that has the key "functions".
func functions(env map[string]any) {
	call := func(name string) func(args ...any) any {
		return func(args ...any) any {
			parts := make([]string, len(args))
			for i, arg := range args {
				parts[i] = fmt.Sprintf("%v", arg)
			}
			return name + "(" + strings.Join(parts, ", ") + ")"
		}
	}
	for _, name := range []string{"add", "div", "half", "score", "greet", "fn"} {
		env[name] = call(name)
	}
	env["fail"] = func(...any) (any, error) { return nil, errors.New("failed on purpose") }
	// Like util/notification/expression/time of Argo CD, with a clock that stands still.
	env["time"] = map[string]any{
		"Now": func(...any) any { return time.Date(2024, 3, 10, 12, 30, 45, 123456789, time.UTC) },
		"Parse": func(args ...any) any {
			result, err := time.Parse(time.RFC3339, args[0].(string))
			if err != nil {
				panic(err)
			}
			return result
		},
		"Second": time.Second, "Minute": time.Minute, "Hour": time.Hour,
		"RFC822": time.RFC822, "RFC1123": time.RFC1123, "RFC3339": time.RFC3339, "Kitchen": time.Kitchen,
	}
}

// numbers turns JSON numbers into int and float64.
func numbers(value any) any {
	switch v := value.(type) {
	case json.Number:
		if i, err := strconv.Atoi(v.String()); err == nil {
			return i
		}
		f, err := v.Float64()
		if err != nil {
			panic(err)
		}
		return f
	case []any:
		for i := range v {
			v[i] = numbers(v[i])
		}
	case map[string]any:
		for k := range v {
			v[k] = numbers(v[k])
		}
	}
	return value
}

type failure struct {
	Error string `json:"error"`
}

func run(source string, eval bool, env any) any {
	var value any
	var err error
	if eval {
		value, err = expr.Eval(source, env)
	} else {
		var program *vm.Program
		program, err = expr.Compile(source)
		if err == nil {
			value, err = expr.Run(program, env)
		}
	}
	if err != nil {
		// A panic of the compiler comes with a stack trace.
		return failure{strings.SplitN(err.Error(), "\ngoroutine ", 2)[0]}
	}
	return describe(value)
}

// stable runs an expression a few times and returns nil if the results differ, for instance in the order of keys.
func stable(source string, eval bool, env any) any {
	result := run(source, eval, env)
	for range 15 {
		if run(source, eval, env) != result {
			return nil
		}
	}
	if address.MatchString(fmt.Sprint(result)) {
		return nil
	}
	return result
}

var address = regexp.MustCompile(`0x[0-9a-f]{6,}`)

func main() {
	log.SetFlags(0)
	data, err := os.ReadFile(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	var envs map[string]any
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.UseNumber()
	if err := decoder.Decode(&envs); err != nil {
		log.Fatal(err)
	}
	for _, env := range envs {
		if env, ok := numbers(env).(map[string]any); ok && env["functions"] != nil {
			functions(env)
		}
	}

	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(nil, 1<<24)
	for in.Scan() {
		var line []string
		if err := json.Unmarshal(in.Bytes(), &line); err != nil {
			log.Fatalf("%s: %v", in.Text(), err)
		}
		done := make(chan []any, 1)
		go func() {
			compiled, evaluated := stable(line[1], false, envs[line[0]]), stable(line[1], true, envs[line[0]])
			switch {
			case compiled == nil || evaluated == nil:
				done <- nil
			case compiled == evaluated:
				done <- []any{line[0], line[1], compiled}
			default:
				done <- []any{line[0], line[1], compiled, evaluated}
			}
		}()
		select {
		case row := <-done:
			if row == nil {
				continue
			}
			if err := encoder.Encode(row); err != nil {
				log.Fatal(err)
			}
		case <-time.After(20 * time.Second):
			log.Fatalf("too slow: %s", line[1])
		}
	}
	if err := in.Err(); err != nil {
		log.Fatal(err)
	}
}
