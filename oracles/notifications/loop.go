package main

import (
	"context"
	"encoding/json"
	"sort"
	"time"

	enginectrl "github.com/argoproj/notifications-engine/pkg/controller"
	log "github.com/sirupsen/logrus"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/argoproj/argo-cd/v3/notification_controller/controller"
)

var appResource = schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}

func init() {
	// Runs the original controller on fake clients until it has nothing left to do, then applies the next steps.
	handlers["controller"] = func(p json.RawMessage) (any, error) {
		in := parse[struct {
			World      world                        `json:"world"`
			Apps       []json.RawMessage            `json:"apps"`
			Updates    [][]json.RawMessage          `json:"updates"`
			Namespaces []string                     `json:"namespaces"`
			Configs    map[string]map[string]string `json:"configs"`
			Responses  []response                   `json:"responses"`
		}](p)
		current = &session{responses: in.Responses}
		var typed []runtime.Object
		for namespace, data := range in.Configs {
			typed = append(typed, &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "argocd-notifications-cm", Namespace: namespace}, Data: data})
		}
		secret := map[string][]byte{}
		for k, v := range in.World.Secret {
			secret[k] = []byte(v)
		}
		typed = append(typed, &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "argocd-notifications-secret", Namespace: "argocd"}, Data: secret})
		var objects []runtime.Object
		for _, app := range in.Apps {
			objects = append(objects, object(app))
		}
		for _, project := range in.World.Projects {
			objects = append(objects, object(project))
		}
		client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
			appResource: "ApplicationList",
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "appprojects"}: "AppProjectList",
		}, objects...)
		registry := enginectrl.NewMetricsRegistry("argocd")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		ctrl := controller.NewController(kubefake.NewSimpleClientset(typed...), client, fakeService{&in.World}, "argocd",
			in.Namespaces, "", registry, "argocd-notifications-secret", "argocd-notifications-cm", in.World.SelfService)
		if err := ctrl.Init(ctx); err != nil {
			return nil, err
		}
		go ctrl.Run(ctx, 1)
		settle := func() []any {
			before := -1
			for quiet := 0; quiet < 6; {
				time.Sleep(25 * time.Millisecond)
				if now := logs.Len(); now == before {
					quiet++
				} else {
					before, quiet = now, 0
				}
			}
			list, err := client.Resource(appResource).List(ctx, metav1.ListOptions{})
			if err != nil {
				panic(err)
			}
			res := []any{}
			for _, app := range list.Items {
				res = append(res, map[string]any{"name": app.GetNamespace() + "/" + app.GetName(), "annotations": app.GetAnnotations()})
			}
			return res
		}
		log.SetLevel(log.InfoLevel)
		phases := []any{settle()}
		for _, update := range in.Updates {
			for _, app := range update {
				// Keep the state that the controller wrote.
				obj := object(app)
				live, err := client.Resource(appResource).Namespace(obj.GetNamespace()).Get(ctx, obj.GetName(), metav1.GetOptions{})
				if err != nil {
					return nil, err
				}
				annotations := obj.GetAnnotations()
				if state, ok := live.GetAnnotations()["notified.notifications.argoproj.io"]; ok {
					if annotations == nil {
						annotations = map[string]string{}
					}
					annotations["notified.notifications.argoproj.io"] = state
				}
				obj.SetAnnotations(annotations)
				if _, err := client.Resource(appResource).Namespace(obj.GetNamespace()).Update(ctx, obj, metav1.UpdateOptions{}); err != nil {
					return nil, err
				}
			}
			phases = append(phases, settle())
		}
		metrics := []string{}
		families, _ := registry.Gather()
		for _, family := range families {
			for _, metric := range family.Metric {
				line := family.GetName()
				for _, label := range metric.Label {
					line += " " + label.GetName() + "=" + label.GetValue()
				}
				value, _ := json.Marshal(metric.Counter.GetValue())
				metrics = append(metrics, line+" "+string(value))
			}
		}
		sort.Strings(metrics)
		return map[string]any{"requests": current.records, "phases": phases, "metrics": metrics, "logs": takeLogs()}, nil
	}
}
