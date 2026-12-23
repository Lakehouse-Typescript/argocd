package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"time"
	_ "unsafe"

	"github.com/argoproj/notifications-engine/pkg/api"
	"github.com/argoproj/notifications-engine/pkg/cmd"
	enginectrl "github.com/argoproj/notifications-engine/pkg/controller"
	"github.com/argoproj/notifications-engine/pkg/services"
	"github.com/argoproj/notifications-engine/pkg/subscriptions"
	"github.com/argoproj/notifications-engine/pkg/triggers"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/tools/cache"

	log "github.com/sirupsen/logrus"

	_ "github.com/argoproj/argo-cd/v3/notification_controller/controller"
	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
	service "github.com/argoproj/argo-cd/v3/util/notification/argocd"
	"github.com/argoproj/argo-cd/v3/util/notification/expression/shared"
	"github.com/argoproj/argo-cd/v3/util/notification/settings"
)

//go:linkname isAppSyncStatusRefreshed github.com/argoproj/argo-cd/v3/notification_controller/controller.isAppSyncStatusRefreshed
func isAppSyncStatusRefreshed(app *unstructured.Unstructured, logEntry *log.Entry) bool

// world is what surrounds an application.
type world struct {
	Data      map[string]string `json:"data"`
	Secret    map[string]string `json:"secret"`
	Namespace string            `json:"namespace"`
	// SelfService leaves the secrets out of the variables.
	SelfService bool                       `json:"selfService"`
	Commits     map[string]json.RawMessage `json:"commits"`
	Details     json.RawMessage            `json:"details"`
	Projects    map[string]json.RawMessage `json:"projects"`
	App         json.RawMessage            `json:"app"`
}

type fakeService struct{ w *world }

func (f fakeService) SetAppProjectInformer(cache.SharedIndexInformer) {}

func (f fakeService) GetCommitMetadata(_ context.Context, repoURL string, sha string, project string) (*shared.CommitMetadata, error) {
	raw, ok := f.w.Commits[sha]
	if !ok {
		return nil, fmt.Errorf("revision %s of %s in project %s not found", sha, repoURL, project)
	}
	res := &shared.CommitMetadata{}
	return res, json.Unmarshal(raw, res)
}

func (f fakeService) GetAppDetails(_ context.Context, app *v1alpha1.Application) (*shared.AppDetail, error) {
	if len(f.w.Details) == 0 {
		return nil, fmt.Errorf("no details of %s", app.Name)
	}
	res := &shared.AppDetail{}
	return res, json.Unmarshal(f.w.Details, res)
}

func (f fakeService) GetAppProject(_ context.Context, name string) (*unstructured.Unstructured, error) {
	raw, ok := f.w.Projects[name]
	if !ok {
		return nil, fmt.Errorf("cannot get application project %w", errors.New("project "+name+" not found"))
	}
	return object(raw), nil
}

func object(raw json.RawMessage) *unstructured.Unstructured {
	res := &unstructured.Unstructured{}
	if err := res.UnmarshalJSON(raw); err != nil {
		panic(err)
	}
	return res
}

func (w *world) config() (*corev1.ConfigMap, *corev1.Secret) {
	data := map[string][]byte{}
	for k, v := range w.Secret {
		data[k] = []byte(v)
	}
	return &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: w.Namespace}, Data: w.Data}, &corev1.Secret{Data: data}
}

func (w *world) api() (api.API, error) {
	var svc service.Service = fakeService{w}
	factory := settings.GetFactorySettings(svc, "", "", w.SelfService)
	cm, secret := w.config()
	cfg, err := api.ParseConfig(cm, secret)
	if err != nil {
		return nil, err
	}
	getVars, err := factory.InitGetVars(cfg, cm, secret)
	if err != nil {
		return nil, err
	}
	return api.NewAPI(*cfg, getVars)
}

// capture is a service that keeps what it should send.
type capture struct{ sent *services.Notification }

func (c *capture) Send(n services.Notification, _ services.Destination) error {
	c.sent = &n
	return nil
}

func parse[T any](p json.RawMessage) T {
	var res T
	if err := json.Unmarshal(p, &res); err != nil {
		panic(err)
	}
	return res
}

func init() {
	handlers["config"] = func(p json.RawMessage) (any, error) {
		w := parse[world](p)
		a, err := w.api()
		res := map[string]any{"logs": takeLogs()}
		if err != nil {
			return res, err
		}
		cfg := a.GetConfig()
		names := []string{}
		for name := range a.GetNotificationServices() {
			names = append(names, name)
		}
		sort.Strings(names)
		subs := []any{}
		for _, s := range cfg.Subscriptions {
			subs = append(subs, map[string]any{"triggers": s.Triggers, "recipients": s.Recipients, "selector": s.Selector.String()})
		}
		res["services"] = names
		res["triggers"] = cfg.Triggers
		res["templates"] = cfg.Templates
		res["subscriptions"] = subs
		res["defaultTriggers"] = cfg.DefaultTriggers
		res["serviceDefaultTriggers"] = cfg.ServiceDefaultTriggers
		return res, nil
	}
	handlers["destinations"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			World   world             `json:"world"`
			Labels  map[string]string `json:"labels"`
			App     map[string]string `json:"annotations"`
			Project map[string]string `json:"project"`
		}](p)
		a, err := in.World.api()
		if err != nil {
			return nil, err
		}
		cfg := a.GetConfig()
		takeLogs()
		res := cfg.GetGlobalDestinations(in.Labels)
		res.Merge(subscriptions.NewAnnotations(in.App).GetDestinations(cfg.DefaultTriggers, cfg.ServiceDefaultTriggers))
		res.Merge(subscriptions.NewAnnotations(in.Project).GetDestinations(cfg.DefaultTriggers, cfg.ServiceDefaultTriggers))
		res.Merge(settings.GetLegacyDestinations(in.Project, cfg.DefaultTriggers, cfg.ServiceDefaultTriggers))
		return res.Dedup(), nil
	}
	handlers["format"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			World     world    `json:"world"`
			Templates []string `json:"templates"`
			Service   string   `json:"service"`
			Recipient string   `json:"recipient"`
		}](p)
		a, err := in.World.api()
		if err != nil {
			return nil, err
		}
		c := &capture{}
		a.AddNotificationService(in.Service, c)
		if err := a.Send(object(in.World.App).Object, in.Templates, services.Destination{Service: in.Service, Recipient: in.Recipient}); err != nil {
			return nil, err
		}
		text, err := json.Marshal(c.sent)
		return string(text), err
	}
	handlers["trigger"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			World   world  `json:"world"`
			Trigger string `json:"trigger"`
		}](p)
		a, err := in.World.api()
		if err != nil {
			return nil, err
		}
		return a.RunTrigger(in.Trigger, object(in.World.App).Object)
	}
	handlers["send"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			World     world      `json:"world"`
			Templates []string   `json:"templates"`
			Service   string     `json:"service"`
			Recipient string     `json:"recipient"`
			Times     int        `json:"times"`
			Responses []response `json:"responses"`
		}](p)
		current = &session{responses: in.Responses}
		a, err := in.World.api()
		if err != nil {
			return nil, err
		}
		log.SetLevel(log.InfoLevel)
		for i := 0; i <= in.Times && err == nil; i++ {
			err = a.Send(object(in.World.App).Object, in.Templates, services.Destination{Service: in.Service, Recipient: in.Recipient})
		}
		return map[string]any{"requests": current.records}, err
	}
	handlers["state"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			Annotation string `json:"annotation"`
			Steps      []struct {
				SelfService bool                     `json:"selfService"`
				Namespace   string                   `json:"namespace"`
				Trigger     string                   `json:"trigger"`
				Result      triggers.ConditionResult `json:"result"`
				Destination services.Destination     `json:"destination"`
				Notified    bool                     `json:"notified"`
			} `json:"steps"`
		}](p)
		state := enginectrl.NewState(in.Annotation)
		changes := []bool{}
		for _, s := range in.Steps {
			changes = append(changes, state.SetAlreadyNotified(s.SelfService, s.Namespace, s.Trigger, s.Result, s.Destination, s.Notified))
		}
		annotations, err := state.Persist(&unstructured.Unstructured{Object: map[string]any{}})
		return map[string]any{"changes": changes, "annotations": annotations}, err
	}
	handlers["refreshed"] = func(p json.RawMessage) (any, error) {
		return isAppSyncStatusRefreshed(object(p), log.WithField("app", "x")), nil
	}
	handlers["annotations"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			Annotations map[string]string `json:"annotations"`
			Op          string            `json:"op"`
			Trigger     string            `json:"trigger"`
			Service     string            `json:"service"`
			Recipients  []string          `json:"recipients"`
		}](p)
		a := subscriptions.NewAnnotations(in.Annotations)
		switch in.Op {
		case "subscribe":
			a.Subscribe(in.Trigger, in.Service, in.Recipients...)
		case "unsubscribe":
			a.Unsubscribe(in.Trigger, in.Service, in.Recipients[0])
		case "has":
			return a.Has(in.Service, in.Recipients[0]), nil
		}
		return a, nil
	}
	handlers["cli"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			World world    `json:"world"`
			Args  []string `json:"args"`
		}](p)
		return runCli(&in.World, in.Args)
	}
	handlers["now"] = func(json.RawMessage) (any, error) { return time.Now().Unix(), nil }
}

func runCli(w *world, args []string) (any, error) {
	dir, err := os.MkdirTemp("", "oracle-cli-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	write := func(name string, value any) string {
		data, _ := json.Marshal(value)
		_ = os.WriteFile(dir+"/"+name, data, 0o600)
		return dir + "/" + name
	}
	secretData := map[string]string{}
	for k, v := range w.Secret {
		secretData[k] = v
	}
	cm := write("cm.yaml", map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": "cm"}, "data": w.Data})
	secret := write("secret.yaml", map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": map[string]any{"name": "secret"}, "stringData": secretData})
	app := write("app.yaml", w.App)
	kubeconfig := write("kubeconfig", map[string]any{
		"apiVersion": "v1", "kind": "Config", "current-context": "x",
		"clusters":   []any{map[string]any{"name": "x", "cluster": map[string]any{"server": "http://127.0.0.1:1"}}},
		"contexts":   []any{map[string]any{"name": "x", "context": map[string]any{"cluster": "x", "user": "x", "namespace": "argocd"}}},
		"users":      []any{map[string]any{"name": "x", "user": map[string]any{}}},
	})
	stdout, stderr := os.Stdout, os.Stderr
	outFile, _ := os.Create(dir + "/stdout")
	errFile, _ := os.Create(dir + "/stderr")
	os.Stdout, os.Stderr = outFile, errFile
	defer func() { os.Stdout, os.Stderr = stdout, stderr }()
	command := cmd.NewToolsCommand("notifications", "argocd admin notifications",
		schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"},
		settings.GetFactorySettings(fakeService{w}, "secret", "cm", false))
	for i := range args {
		if args[i] == "@APP@" {
			args[i] = app
		}
	}
	command.SetArgs(append(args, "--config-map", cm, "--secret", secret, "--kubeconfig", kubeconfig))
	command.SilenceUsage = true
	command.SilenceErrors = true
	runErr := command.Execute()
	outFile.Close()
	errFile.Close()
	outText, _ := os.ReadFile(dir + "/stdout")
	errText, _ := os.ReadFile(dir + "/stderr")
	return map[string]any{"stdout": string(outText), "stderr": string(errText)}, runErr
}
