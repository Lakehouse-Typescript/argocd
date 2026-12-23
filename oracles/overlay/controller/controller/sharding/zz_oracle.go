package sharding

import (
	"encoding/json"
	"os"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
)

// OracleShards assigns clusters to shards.
func OracleShards(input []byte) (any, error) {
	var q struct {
		Clusters []struct {
			ID     string
			Server string
			Shard  *int64
		}
		Apps      map[string]int
		Replicas  int
		Algorithm string
	}
	if err := json.Unmarshal(input, &q); err != nil {
		return nil, err
	}
	clusters := &v1alpha1.ClusterList{}
	for _, c := range q.Clusters {
		clusters.Items = append(clusters.Items, v1alpha1.Cluster{ID: c.ID, Server: c.Server, Shard: c.Shard})
	}
	apps := &v1alpha1.ApplicationList{}
	n := 0
	for server, count := range q.Apps {
		for range count {
			n++
			a := v1alpha1.Application{}
			a.Name = "app-" + string(rune('a'+n%26)) + time.Duration(n).String()
			a.Spec.Destination.Server = server
			apps.Items = append(apps.Items, a)
		}
	}
	s := NewClusterSharding(nil, 0, q.Replicas, q.Algorithm)
	s.Init(clusters, apps)
	return s.GetDistribution(), nil
}

// OracleMapping enters a controller into the mapping. Heartbeats are given in seconds before now.
func OracleMapping(input []byte) (any, error) {
	var q struct {
		Known []struct {
			Shard     int
			Name      string
			Heartbeat *int
		}
		Hostname string
		Replicas int
		Shard    int
	}
	if err := json.Unmarshal(input, &q); err != nil {
		return nil, err
	}
	now := time.Now()
	var known []shardApplicationControllerMapping
	for _, k := range q.Known {
		m := shardApplicationControllerMapping{ShardNumber: k.Shard, ControllerName: k.Name}
		if k.Heartbeat != nil {
			m.HeartbeatTime = metav1.NewTime(now.Add(-time.Duration(*k.Heartbeat) * time.Second))
		}
		known = append(known, m)
	}
	shard, entries := getOrUpdateShardNumberForController(known, q.Hostname, q.Replicas, q.Shard)
	r := []any{}
	for _, e := range entries {
		age := any(nil)
		if !e.HeartbeatTime.IsZero() {
			age = int(now.Sub(e.HeartbeatTime.Time).Seconds() + 0.5)
		}
		r = append(r, map[string]any{"shard": e.ShardNumber, "name": e.ControllerName, "heartbeat": age})
	}
	return map[string]any{"shard": shard, "entries": r}, nil
}

// OracleHostname reads the shard from a host name.
func OracleHostname(input []byte) (any, error) {
	var name string
	_ = json.Unmarshal(input, &name)
	osHostnameFunction = func() (string, error) { return name, nil }
	defer func() { osHostnameFunction = os.Hostname }()
	return InferShard()
}
