package controllers

import (
	"context"
	"time"

	"sigs.k8s.io/controller-runtime/pkg/client"

	argov1alpha1 "github.com/argoproj/argo-cd/v3/pkg/apis/application/v1alpha1"
)

func ZZShouldRequeueForApplication(a, b *argov1alpha1.Application, progressive bool) bool {
	return shouldRequeueForApplication(a, b, progressive)
}

func ZZShouldRequeueForApplicationSet(a, b *argov1alpha1.ApplicationSet, progressive bool) bool {
	return shouldRequeueForApplicationSet(a, b, progressive)
}

func (r *ApplicationSetReconciler) ZZMinRequeueAfter(a *argov1alpha1.ApplicationSet) time.Duration {
	return r.getMinRequeueAfter(a)
}

func (r *ApplicationSetReconciler) ZZValidate(ctx context.Context, apps []argov1alpha1.Application, a argov1alpha1.ApplicationSet) (map[string]error, error) {
	return r.validateGeneratedApplications(ctx, apps, a)
}

func ZZControllerIndexer(o client.Object) []string { return appControllerIndexer(o) }
