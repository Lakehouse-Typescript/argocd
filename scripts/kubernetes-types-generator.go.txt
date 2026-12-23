package main

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strings"

	"github.com/argoproj/argo-cd/gitops-engine/v3/pkg/utils/kube/scheme"
	"k8s.io/apimachinery/pkg/api/resource"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
)

type out struct {
	Kinds   map[string]string         `json:"kinds"`
	Names   map[string]string         `json:"names"`
	Structs map[string][][]any        `json:"structs"`
	// Types that settings may name for a field of a custom resource (util/argo/normalizers/corev1_known_types.go).
	Fields map[string]string `json:"fields"`
}

var o = out{Kinds: map[string]string{}, Structs: map[string][][]any{}, Names: map[string]string{}, Fields: map[string]string{}}
var ids = map[reflect.Type]string{}

func typeExpr(t reflect.Type) string {
	switch t {
	case reflect.TypeOf(metav1.Time{}):
		return "t"
	case reflect.TypeOf(metav1.MicroTime{}):
		return "T"
	case reflect.TypeOf(metav1.Duration{}):
		return "d"
	case reflect.TypeOf(resource.Quantity{}):
		return "q"
	case reflect.TypeOf(intstr.IntOrString{}):
		return "x"
	case reflect.TypeOf(runtime.RawExtension{}), reflect.TypeOf(metav1.FieldsV1{}):
		return "r"
	}
	switch t.Kind() {
	case reflect.Ptr:
		return "*" + typeExpr(t.Elem())
	case reflect.String:
		return "s"
	case reflect.Bool:
		return "b"
	case reflect.Int32, reflect.Int64, reflect.Int, reflect.Int16, reflect.Int8, reflect.Uint32, reflect.Uint64, reflect.Uint8, reflect.Uint16:
		return "i"
	case reflect.Float32, reflect.Float64:
		return "f"
	case reflect.Slice:
		if t.Elem().Kind() == reflect.Uint8 {
			return "y"
		}
		return "[" + typeExpr(t.Elem())
	case reflect.Map:
		return "{" + typeExpr(t.Elem())
	case reflect.Struct:
		return "@" + structID(t)
	case reflect.Interface:
		return "r"
	}
	panic(fmt.Sprint("type ", t))
}

func structID(t reflect.Type) string {
	if id, ok := ids[t]; ok {
		return id
	}
	// The JSON marshaler check: a struct with a custom marshaler that we do not know is an error.
	if t.Implements(reflect.TypeOf((*json.Marshaler)(nil)).Elem()) || reflect.PointerTo(t).Implements(reflect.TypeOf((*json.Marshaler)(nil)).Elem()) {
		fmt.Fprintln(os.Stderr, "custom marshaler:", t.String())
	}
	id := fmt.Sprint(len(ids))
	ids[t] = id
	o.Names[id] = strings.TrimPrefix(strings.TrimPrefix(t.PkgPath(), "k8s.io/api/"), "k8s.io/apimachinery/pkg/apis/") + "." + t.Name()
	o.Structs[id] = fields(t)
	return id
}

func fields(t reflect.Type) [][]any {
	var res [][]any
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		tag := f.Tag.Get("json")
		parts := strings.Split(tag, ",")
		if parts[0] == "-" {
			continue
		}
		if parts[0] == "" && f.Anonymous {
			ft := f.Type
			if ft.Kind() == reflect.Ptr {
				ft = ft.Elem()
			}
			res = append(res, fields(ft)...)
			continue
		}
		if parts[0] == "" {
			fmt.Fprintln(os.Stderr, "no json name", t, f.Name)
			continue
		}
		flags := ""
		for _, p := range parts[1:] {
			if p == "omitempty" {
				flags += "o"
			}
			if p == "omitzero" {
				flags += "z"
			}
		}
		entry := []any{parts[0], typeExpr(f.Type), flags}
		ps := f.Tag.Get("patchStrategy")
		mk := f.Tag.Get("patchMergeKey")
		if ps != "" || mk != "" {
			entry = append(entry, ps)
			if mk != "" {
				entry = append(entry, mk)
			}
		} else if flags == "" {
			entry = entry[:2]
		}
		res = append(res, entry)
	}
	return res
}

func main() {
	var keys []string
	types := map[string]reflect.Type{}
	for gvk, t := range scheme.Scheme.AllKnownTypes() {
		if gvk.Version == runtime.APIVersionInternal {
			continue
		}
		if _, ok := t.FieldByName("ObjectMeta"); !ok {
			continue
		}
		k := gvk.GroupVersion().String() + "/" + gvk.Kind
		keys = append(keys, k)
		types[k] = t
	}
	sort.Strings(keys)
	for _, k := range keys {
		o.Kinds[k] = structID(types[k])
	}
	for _, v := range fieldTypes {
		t := reflect.TypeOf(v)
		o.Fields["core/v1/"+t.Name()] = typeExpr(t)
	}
	o.Fields["core/Quantity"] = typeExpr(reflect.TypeOf(resource.Quantity{}))
	o.Fields["meta/v1/Duration"] = typeExpr(reflect.TypeOf(metav1.Duration{}))
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(o)
}

var fieldTypes = []any{
	corev1.AWSElasticBlockStoreVolumeSource{},
	corev1.Affinity{},
	corev1.AppArmorProfile{},
	corev1.AttachedVolume{},
	corev1.AvoidPods{},
	corev1.AzureDiskVolumeSource{},
	corev1.AzureFilePersistentVolumeSource{},
	corev1.AzureFileVolumeSource{},
	corev1.Binding{},
	corev1.CSIPersistentVolumeSource{},
	corev1.CSIVolumeSource{},
	corev1.Capabilities{},
	corev1.CephFSPersistentVolumeSource{},
	corev1.CephFSVolumeSource{},
	corev1.CinderPersistentVolumeSource{},
	corev1.CinderVolumeSource{},
	corev1.ClientIPConfig{},
	corev1.ClusterTrustBundleProjection{},
	corev1.ComponentCondition{},
	corev1.ComponentStatus{},
	corev1.ComponentStatusList{},
	corev1.ConfigMap{},
	corev1.ConfigMapEnvSource{},
	corev1.ConfigMapKeySelector{},
	corev1.ConfigMapList{},
	corev1.ConfigMapNodeConfigSource{},
	corev1.ConfigMapProjection{},
	corev1.ConfigMapVolumeSource{},
	corev1.Container{},
	corev1.ContainerExtendedResourceRequest{},
	corev1.ContainerImage{},
	corev1.ContainerPort{},
	corev1.ContainerResizePolicy{},
	corev1.ContainerRestartRule{},
	corev1.ContainerRestartRuleOnExitCodes{},
	corev1.ContainerState{},
	corev1.ContainerStateRunning{},
	corev1.ContainerStateTerminated{},
	corev1.ContainerStateWaiting{},
	corev1.ContainerStatus{},
	corev1.ContainerUser{},
	corev1.DaemonEndpoint{},
	corev1.DownwardAPIProjection{},
	corev1.DownwardAPIVolumeFile{},
	corev1.DownwardAPIVolumeSource{},
	corev1.EmptyDirVolumeSource{},
	corev1.EndpointAddress{},
	corev1.EndpointPort{},
	corev1.EndpointSubset{},
	corev1.Endpoints{},
	corev1.EndpointsList{},
	corev1.EnvFromSource{},
	corev1.EnvVar{},
	corev1.EnvVarSource{},
	corev1.EphemeralContainer{},
	corev1.EphemeralContainerCommon{},
	corev1.EphemeralVolumeSource{},
	corev1.Event{},
	corev1.EventList{},
	corev1.EventSeries{},
	corev1.EventSource{},
	corev1.EvictionResponder{},
	corev1.ExecAction{},
	corev1.FCVolumeSource{},
	corev1.FileKeySelector{},
	corev1.FlexPersistentVolumeSource{},
	corev1.FlexVolumeSource{},
	corev1.FlockerVolumeSource{},
	corev1.GCEPersistentDiskVolumeSource{},
	corev1.GRPCAction{},
	corev1.GitRepoVolumeSource{},
	corev1.GlusterfsPersistentVolumeSource{},
	corev1.GlusterfsVolumeSource{},
	corev1.HTTPGetAction{},
	corev1.HTTPHeader{},
	corev1.HostAlias{},
	corev1.HostIP{},
	corev1.HostPathVolumeSource{},
	corev1.ISCSIPersistentVolumeSource{},
	corev1.ISCSIVolumeSource{},
	corev1.ImageVolumeSource{},
	corev1.ImageVolumeStatus{},
	corev1.KeyToPath{},
	corev1.Lifecycle{},
	corev1.LifecycleHandler{},
	corev1.LimitRange{},
	corev1.LimitRangeItem{},
	corev1.LimitRangeList{},
	corev1.LimitRangeSpec{},
	corev1.LinuxContainerUser{},
	corev1.List{},
	corev1.LoadBalancerIngress{},
	corev1.LoadBalancerStatus{},
	corev1.LocalObjectReference{},
	corev1.LocalVolumeSource{},
	corev1.ModifyVolumeStatus{},
	corev1.NFSVolumeSource{},
	corev1.Namespace{},
	corev1.NamespaceCondition{},
	corev1.NamespaceList{},
	corev1.NamespaceSpec{},
	corev1.NamespaceStatus{},
	corev1.Node{},
	corev1.NodeAddress{},
	corev1.NodeAffinity{},
	corev1.NodeAllocatableMappedResources{},
	corev1.NodeAllocatableOverheadResources{},
	corev1.NodeAllocatableResourceClaimStatus{},
	corev1.NodeCondition{},
	corev1.NodeConfigSource{},
	corev1.NodeConfigStatus{},
	corev1.NodeDaemonEndpoints{},
	corev1.NodeFeatures{},
	corev1.NodeList{},
	corev1.NodePodPreemptionPolicy{},
	corev1.NodeProxyOptions{},
	corev1.NodeRuntimeHandler{},
	corev1.NodeRuntimeHandlerFeatures{},
	corev1.NodeSelector{},
	corev1.NodeSelectorRequirement{},
	corev1.NodeSelectorTerm{},
	corev1.NodeSpec{},
	corev1.NodeStatus{},
	corev1.NodeSwapStatus{},
	corev1.NodeSystemInfo{},
	corev1.ObjectFieldSelector{},
	corev1.ObjectReference{},
	corev1.PersistentVolume{},
	corev1.PersistentVolumeClaim{},
	corev1.PersistentVolumeClaimCondition{},
	corev1.PersistentVolumeClaimList{},
	corev1.PersistentVolumeClaimSpec{},
	corev1.PersistentVolumeClaimStatus{},
	corev1.PersistentVolumeClaimTemplate{},
	corev1.PersistentVolumeClaimVolumeSource{},
	corev1.PersistentVolumeList{},
	corev1.PersistentVolumeSource{},
	corev1.PersistentVolumeSpec{},
	corev1.PersistentVolumeStatus{},
	corev1.PhotonPersistentDiskVolumeSource{},
	corev1.Pod{},
	corev1.PodAffinity{},
	corev1.PodAffinityTerm{},
	corev1.PodAntiAffinity{},
	corev1.PodAttachOptions{},
	corev1.PodCertificateProjection{},
	corev1.PodCondition{},
	corev1.PodDNSConfig{},
	corev1.PodDNSConfigOption{},
	corev1.PodExecOptions{},
	corev1.PodExtendedResourceClaimStatus{},
	corev1.PodIP{},
	corev1.PodList{},
	corev1.PodLogOptions{},
	corev1.PodOS{},
	corev1.PodPortForwardOptions{},
	corev1.PodProxyOptions{},
	corev1.PodReadinessGate{},
	corev1.PodResourceClaim{},
	corev1.PodResourceClaimStatus{},
	corev1.PodSchedulingGate{},
	corev1.PodSchedulingGroup{},
	corev1.PodSecurityContext{},
	corev1.PodSignature{},
	corev1.PodSpec{},
	corev1.PodStatus{},
	corev1.PodTemplate{},
	corev1.PodTemplateList{},
	corev1.PodTemplateSpec{},
	corev1.PodVolumeHealth{},
	corev1.PortStatus{},
	corev1.PortworxVolumeSource{},
	corev1.Preconditions{},
	corev1.PreferAvoidPodsEntry{},
	corev1.PreferredSchedulingTerm{},
	corev1.Probe{},
	corev1.ProbeHandler{},
	corev1.ProjectedVolumeSource{},
	corev1.QuobyteVolumeSource{},
	corev1.RBDPersistentVolumeSource{},
	corev1.RBDVolumeSource{},
	corev1.RangeAllocation{},
	corev1.ReplicationController{},
	corev1.ReplicationControllerCondition{},
	corev1.ReplicationControllerList{},
	corev1.ReplicationControllerSpec{},
	corev1.ReplicationControllerStatus{},
	corev1.ResourceClaim{},
	corev1.ResourceFieldSelector{},
	corev1.ResourceHealth{},
	corev1.ResourceList{},
	corev1.ResourceQuota{},
	corev1.ResourceQuotaList{},
	corev1.ResourceQuotaSpec{},
	corev1.ResourceQuotaStatus{},
	corev1.ResourceRequirements{},
	corev1.ResourceStatus{},
	corev1.SELinuxOptions{},
	corev1.ScaleIOPersistentVolumeSource{},
	corev1.ScaleIOVolumeSource{},
	corev1.ScopeSelector{},
	corev1.ScopedResourceSelectorRequirement{},
	corev1.SeccompProfile{},
	corev1.Secret{},
	corev1.SecretEnvSource{},
	corev1.SecretKeySelector{},
	corev1.SecretList{},
	corev1.SecretProjection{},
	corev1.SecretReference{},
	corev1.SecretVolumeSource{},
	corev1.SecurityContext{},
	corev1.SerializedReference{},
	corev1.Service{},
	corev1.ServiceAccount{},
	corev1.ServiceAccountList{},
	corev1.ServiceAccountTokenProjection{},
	corev1.ServiceList{},
	corev1.ServicePort{},
	corev1.ServiceProxyOptions{},
	corev1.ServiceSpec{},
	corev1.ServiceStatus{},
	corev1.SessionAffinityConfig{},
	corev1.SleepAction{},
	corev1.StorageOSPersistentVolumeSource{},
	corev1.StorageOSVolumeSource{},
	corev1.Sysctl{},
	corev1.TCPSocketAction{},
	corev1.Taint{},
	corev1.Toleration{},
	corev1.TopologySelectorLabelRequirement{},
	corev1.TopologySelectorTerm{},
	corev1.TopologySpreadConstraint{},
	corev1.TypedLocalObjectReference{},
	corev1.TypedObjectReference{},
	corev1.Volume{},
	corev1.VolumeDevice{},
	corev1.VolumeHealthCondition{},
	corev1.VolumeHealthStatus{},
	corev1.VolumeMount{},
	corev1.VolumeMountStatus{},
	corev1.VolumeNodeAffinity{},
	corev1.VolumeProjection{},
	corev1.VolumeResourceRequirements{},
	corev1.VolumeSource{},
	corev1.VolumeStatus{},
	corev1.VsphereVirtualDiskVolumeSource{},
	corev1.WeightedPodAffinityTerm{},
	corev1.WindowsSecurityContextOptions{},
}
