// Command oracle-cluster answers calls of the argocd-typescript cluster tests with the original Go code.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"

	livecache "github.com/argoproj/argo-cd/v3/controller/cache"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube"
	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/tracing"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/klog/v2"
	"k8s.io/klog/v2/textlogger"
	cmdutil "k8s.io/kubectl/pkg/cmd/util"
)

type call struct {
	Op string          `json:"op"`
	P  json.RawMessage `json:"p"`
}

type params struct {
	Object       json.RawMessage `json:"object"`
	DryRun       string          `json:"dryRun"`
	Force        bool            `json:"force"`
	Validate     bool            `json:"validate"`
	ServerSide   bool            `json:"serverSide"`
	Manager      string          `json:"manager"`
	Group        string          `json:"group"`
	Version      string          `json:"version"`
	CustomLabels []string        `json:"customLabels"`
	Steps        []struct {
		Set    map[string]any `json:"set"`
		Delete []string       `json:"delete"`
	} `json:"steps"`
}

func restConfig() *rest.Config {
	config, err := clientcmd.BuildConfigFromFlags("", os.Getenv("KUBECONFIG"))
	if err != nil {
		panic(err)
	}
	config.QPS, config.Burst = 100, 200
	return config
}

func dryRun(name string) cmdutil.DryRunStrategy {
	return map[string]cmdutil.DryRunStrategy{"client": cmdutil.DryRunClient, "server": cmdutil.DryRunServer}[name]
}

func handle(c call) (any, error) {
	switch c.Op {
	case "kubeconfig":
		return kubeconfig(c.P)
	case "cluster-config":
		return clusterConfig(c.P)
	case "response":
		return response(c.P)
	}
	var p params
	if err := json.Unmarshal(c.P, &p); err != nil {
		return nil, err
	}
	if c.Op == "hierarchy" {
		return livecache.OracleHierarchy(p.Steps), nil
	}
	obj := &unstructured.Unstructured{}
	if err := obj.UnmarshalJSON(p.Object); err != nil {
		return nil, err
	}
	cmd := &kube.KubectlCmd{Log: textlogger.NewLogger(textlogger.NewConfig(textlogger.Output(io.Discard))), Tracer: tracing.NopTracer{}}
	ctx := context.Background()
	switch c.Op {
	case "convert":
		return cmd.ConvertToVersion(obj, p.Group, p.Version)
	case "info":
		return livecache.OraclePopulate(obj, p.CustomLabels), nil
	}
	ops, cleanup, err := cmd.ManageResources(restConfig())
	if err != nil {
		return nil, err
	}
	defer cleanup()
	switch c.Op {
	case "apply":
		return ops.ApplyResource(ctx, obj, dryRun(p.DryRun), p.Force, p.Validate, p.ServerSide, p.Manager)
	case "create":
		return ops.CreateResource(ctx, obj, dryRun(p.DryRun), p.Validate)
	case "replace":
		return ops.ReplaceResource(ctx, obj, dryRun(p.DryRun), p.Force)
	case "update":
		if _, err := ops.UpdateResource(ctx, obj, dryRun(p.DryRun)); err != nil {
			return nil, err
		}
		return "", nil
	case "createObject":
		_, err := cmd.CreateResource(ctx, restConfig(), obj.GroupVersionKind(), obj.GetName(), obj.GetNamespace(), obj, metav1.CreateOptions{})
		return "", err
	case "get":
		return cmd.GetResource(ctx, restConfig(), obj.GroupVersionKind(), obj.GetName(), obj.GetNamespace())
	}
	return nil, fmt.Errorf("unknown op %q", c.Op)
}

func main() {
	klog.SetOutput(io.Discard)
	klog.LogToStderr(false)
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 1<<20), 64<<20)
	out := bufio.NewWriter(os.Stdout)
	defer out.Flush()
	for scanner.Scan() {
		var c call
		answer := map[string]any{}
		if err := json.Unmarshal(scanner.Bytes(), &c); err != nil {
			answer["error"] = err.Error()
		} else if result, err := handle(c); err != nil {
			answer["error"] = err.Error()
		} else {
			answer["result"] = result
		}
		line, err := json.Marshal(answer)
		if err != nil {
			line, _ = json.Marshal(map[string]any{"error": err.Error()})
		}
		_, _ = out.Write(append(line, '\n'))
		_ = out.Flush()
	}
}
