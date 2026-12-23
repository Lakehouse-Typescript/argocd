// Answers questions about messages with the original's generated code: one JSON call per line, one answer per line.
package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"math"
	"math/rand"
	"os"
	"reflect"
	"strings"
	"time"

	golangproto "github.com/golang/protobuf/proto" //nolint:staticcheck
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
)

type wireMessage interface {
	Marshal() ([]byte, error)
	Unmarshal([]byte) error
}

func toWire(v any) ([]byte, error) {
	if m, ok := v.(wireMessage); ok {
		return m.Marshal()
	}
	return golangproto.Marshal(v.(golangproto.Message))
}

func fromWire(data []byte, v any) error {
	if m, ok := v.(wireMessage); ok {
		return m.Unmarshal(data)
	}
	return golangproto.Unmarshal(data, v.(golangproto.Message))
}

func newMessage(id string) any {
	m := byID[id]
	if m == nil {
		panic("unknown message " + id)
	}
	return reflect.New(m.typ).Interface()
}

func b64(data []byte) string { return base64.StdEncoding.EncodeToString(data) }

func unb64(s string) []byte {
	data, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return data
}

type question struct {
	Type string `json:"type"`
	Seed int64  `json:"seed"`
	Data string `json:"data"`
}

var questions = map[string]func(q question) (any, error){
	// A random message: its bytes, the JSON of the message that a receiver has, and the bytes of what that JSON means.
	"random": func(q question) (any, error) {
		h := fnv.New64a()
		_, _ = h.Write([]byte(q.Type))
		v := newMessage(q.Type)
		_, hasOneof := v.(interface{ XXX_OneofWrappers() []any })
		f := filler{rand.New(rand.NewSource(q.Seed ^ int64(h.Sum64()))), hasOneof} //nolint:gosec
		f.fill(reflect.ValueOf(v).Elem(), 0, false)
		first, err := toWire(v)
		if err != nil {
			return nil, err
		}
		received := newMessage(q.Type)
		if err := fromWire(first, received); err != nil {
			return nil, err
		}
		text, err := json.Marshal(received)
		if err != nil {
			return nil, err
		}
		if _, ok := v.(interface{ XXX_OneofWrappers() []any }); ok {
			// Go cannot read the JSON of a `oneof`.
			return map[string]string{"wire": b64(first), "again": "="}, nil
		}
		read := newMessage(q.Type)
		if err := json.Unmarshal(text, read); err != nil {
			return nil, err
		}
		second, err := toWire(read)
		if err != nil {
			return map[string]string{"wire": b64(first), "json": string(text)}, nil
		}
		again := b64(second)
		if again == b64(first) {
			again = "="
		}
		return map[string]string{"wire": b64(first), "json": string(text), "again": again}, nil
	},
	// Bytes to JSON.
	"decode": func(q question) (any, error) {
		v := newMessage(q.Type)
		if err := fromWire(unb64(q.Data), v); err != nil {
			return nil, err
		}
		text, err := json.Marshal(v)
		if err != nil {
			return nil, fmt.Errorf("JSON: %w", err)
		}
		return string(text), nil
	},
	// JSON to bytes, as the REST gateway reads a request body.
	"encode": func(q question) (any, error) {
		v := newMessage(q.Type)
		if err := json.NewDecoder(strings.NewReader(q.Data)).Decode(v); err != nil {
			return nil, err
		}
		data, err := toWire(v)
		return b64(data), err
	},
	"workaround": answerWorkaround,
}

type filler struct {
	*rand.Rand
	isPlain bool // no value that is lost on the way through JSON
}

var texts = []string{
	"", "", "a", "guestbook", "default", "https://example.com/repo.git", "<b>&amp;</b>", "größe", "日本語", "😀", "\u2028\u2029",
	"line\nbreak\ttab", "\"quoted\\\"", "\x00\x01\x1f\x7f", "10", "true", "__proto__", "constructor", "a/b~c", strings.Repeat("long ", 60),
	"bad \xff\xfe utf8 \xed\xa0\x80 \xe4\xbd end", "\ufffd",
}

var keys = []string{"a", "b", "z", "10", "9", "é", "__proto__", "constructor", "app.kubernetes.io/name", "", "😀", "\uffee"}

func (f filler) text() string {
	text := texts[f.Intn(len(texts))]
	if f.isPlain {
		text = strings.ToValidUTF8(text, "")
	}
	return text
}

func (f filler) integer(bits int) int64 {
	limit := int64(math.MaxInt32)
	if bits == 64 {
		limit = math.MaxInt64
	}
	switch f.Intn(9) {
	case 0, 1:
		return 0
	case 2:
		return limit
	case 3:
		return -limit - 1
	case 4:
		return -int64(f.Intn(300))
	case 5:
		return f.Int63n(limit)
	case 6:
		return min(limit, 1<<53+int64(f.Intn(3)-1))
	}
	return int64(f.Intn(300))
}

func (f filler) time() time.Time {
	switch n := f.Intn(6); {
	case n == 0 && !f.isPlain:
		return time.Time{}
	case n == 1:
		return time.Unix(0, 0)
	case n == 2:
		return time.Unix(f.Int63n(315537897600)-62135596800, f.Int63n(1e9)).In(time.FixedZone("", 7200))
	}
	return time.Unix(1700000000+f.Int63n(1e8), f.Int63n(1e9)).UTC()
}

// raw makes a JSON text the way encoding/json writes it.
func (f filler) raw(depth int) any {
	switch n := f.Intn(9); {
	case n < 2 && depth < 3:
		out := map[string]any{}
		for range f.Intn(4) {
			out[keys[f.Intn(len(keys))]] = f.raw(depth + 1)
		}
		return out
	case n < 4 && depth < 3:
		out := []any{}
		for range f.Intn(3) {
			out = append(out, f.raw(depth+1))
		}
		return out
	case n == 4:
		return nil
	case n == 5:
		return f.integer(64)
	case n == 6:
		return []float64{0.5, 1e21, 1e-7, 1.5e300, -0.25, 123456.789}[f.Intn(6)]
	case n == 7:
		return f.Intn(2) == 0
	}
	return f.text()
}

func (f filler) rawBytes() []byte {
	if f.isPlain {
		return []byte("[1]")
	}
	if f.Intn(5) == 0 {
		return nil
	}
	data, err := json.Marshal(f.raw(0))
	if err != nil {
		panic(err)
	}
	return data
}

// fill sets a value; isProto3 is true for service messages, whose maps Go sends in random order.
func (f filler) fill(v reflect.Value, depth int, isProto3 bool) {
	switch p := v.Addr().Interface().(type) {
	case *metav1.Time:
		p.Time = f.time()
		return
	case *metav1.MicroTime:
		p.Time = f.time()
		return
	case *intstr.IntOrString:
		if f.Intn(2) == 0 {
			*p = intstr.FromInt32(int32(f.integer(32)))
		} else {
			*p = intstr.FromString(f.text())
		}
		return
	case *runtime.RawExtension:
		p.Raw = f.rawBytes()
		return
	case *metav1.FieldsV1:
		p.Raw = f.rawBytes()
		return
	case *apiextensionsv1.JSON:
		p.Raw = f.rawBytes()
		return
	}
	switch v.Kind() {
	case reflect.String:
		v.SetString(f.text())
	case reflect.Bool:
		v.SetBool(f.Intn(2) == 0)
	case reflect.Int32:
		v.SetInt(f.integer(32))
	case reflect.Int64:
		v.SetInt(f.integer(64))
	case reflect.Uint64:
		v.SetUint(uint64(f.integer(64)))
	case reflect.Pointer:
		v.Set(reflect.New(v.Type().Elem()))
		f.fill(v.Elem(), depth, isProto3)
	case reflect.Slice:
		f.fillSlice(v, depth, isProto3)
	case reflect.Map:
		f.fillMap(v, depth, isProto3)
	case reflect.Struct:
		f.fillStruct(v, depth)
	default:
		panic("cannot fill " + v.Type().String())
	}
}

func (f filler) fillSlice(v reflect.Value, depth int, isProto3 bool) {
	n := f.Intn(5) - 1
	if f.isPlain {
		n = max(n, 1)
	}
	if n < 0 || depth > 3 && n > 1 && !f.isPlain {
		return
	}
	v.Set(reflect.MakeSlice(v.Type(), n, n))
	if v.Type().Elem().Kind() == reflect.Uint8 {
		_, _ = f.Read(v.Bytes())
		return
	}
	for i := range n {
		f.fill(v.Index(i), depth+1, isProto3)
	}
}

func (f filler) fillMap(v reflect.Value, depth int, isProto3 bool) {
	n := f.Intn(5) - 1
	if n < 0 {
		return
	}
	if isProto3 {
		n = min(n, 1)
	}
	v.Set(reflect.MakeMap(v.Type()))
	for range n {
		item := reflect.New(v.Type().Elem()).Elem()
		f.fill(item, depth+1, isProto3)
		v.SetMapIndex(reflect.ValueOf(keys[f.Intn(len(keys))]), item)
	}
}

func (f filler) fillStruct(v reflect.Value, depth int) {
	for i := range v.NumField() {
		field := v.Type().Field(i)
		if !field.IsExported() || strings.HasPrefix(field.Name, "XXX_") {
			continue
		}
		if field.Tag.Get("protobuf_oneof") != "" {
			wrappers := v.Addr().Interface().(interface{ XXX_OneofWrappers() []any }).XXX_OneofWrappers()
			if n := f.Intn(len(wrappers) + 1); n < len(wrappers) {
				w := reflect.New(reflect.TypeOf(wrappers[n]).Elem())
				f.fill(w.Elem().Field(0), depth+1, true)
				v.Field(i).Set(w)
			}
			continue
		}
		tag := field.Tag.Get("protobuf")
		isRequired := strings.Contains(tag, ",req,")
		if !isRequired && (f.Intn(4) == 0 || depth > 4 && f.Intn(3) > 0) {
			continue
		}
		// The generated code of services sends maps in random order, that of the API objects sorts them.
		isService := !strings.Contains(v.Type().PkgPath(), "/v1alpha1") && !strings.HasPrefix(v.Type().PkgPath(), "k8s.io/")
		f.fill(v.Field(i), depth+1, isService)
	}
}

func answerQuestions() {
	for _, s := range services {
		describe(s, protoFile(s.file))
	}
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for {
		line, err := in.ReadBytes('\n')
		if len(line) > 1 {
			fmt.Fprintf(out, "%s\n", answer(line))
		}
		if err == io.EOF {
			return
		}
	}
}

func answer(line []byte) (out []byte) {
	var call struct {
		Op string          `json:"op"`
		P  json.RawMessage `json:"p"`
	}
	if err := json.Unmarshal(line, &call); err != nil {
		panic(err)
	}
	defer func() {
		if r := recover(); r != nil {
			out, _ = json.Marshal(map[string]string{"error": fmt.Sprint("panic: ", r)})
		}
	}()
	var result any
	var err error
	switch call.Op {
	case "rest":
		result, err = answerRest(call.P)
	case "reflection":
		result, err = answerReflection(call.P)
	default:
		var q question
		if err := json.Unmarshal(call.P, &q); err != nil {
			panic(err)
		}
		result, err = questions[call.Op](q)
	}
	if err != nil {
		out, _ = json.Marshal(map[string]string{"error": err.Error()})
		return out
	}
	out, _ = json.Marshal(map[string]any{"result": result})
	return out
}
