/** Applications and clusters that the controller must leave alone. */
import { annotationOf } from '../kube/types.ts';

const SKIP_ANNOTATION = 'argocd.argoproj.io/skip-reconcile';
const TRUE_TEXTS = new Set(['1', 't', 'T', 'TRUE', 'true', 'True']);

/** True when an annotation of an application or a cluster asks the controller to leave it alone. */
export const isReconcileSkipped = ({
  metadata,
  annotations,
}: {
  metadata?: { annotations?: Record<string, string> };
  annotations?: Record<string, string>;
}): boolean => TRUE_TEXTS.has(annotationOf({ metadata: metadata ?? { annotations } }, SKIP_ANNOTATION) ?? '');
