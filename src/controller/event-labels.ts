/** The labels of Kubernetes events about applications. */
import type { Application, AppProject } from '../api/types.ts';
import { matchInList } from '../glob/index.ts';
import { labelsOf } from '../kube/types.ts';

/** Which labels of applications and projects events get; the keys may be patterns. */
export interface EventLabelSettings {
  getIncludeEventLabelKeys(): readonly string[];
  getExcludeEventLabelKeys(): readonly string[];
}

/** Labels of the application and of its project, as far as the settings allow them. The application wins. */
export function eventLabels(
  application: Application,
  project: AppProject | undefined,
  settings: EventLabelSettings,
): Record<string, string> {
  const [included, excluded] = [settings.getIncludeEventLabelKeys(), settings.getExcludeEventLabelKeys()];
  if (included.length === 0) return {};
  const labels = { ...labelsOf(project), ...labelsOf(application) };
  return Object.fromEntries(
    Object.entries(labels).filter(
      ([key]) => matchInList(included, key, 'glob') && !matchInList(excluded, key, 'glob'),
    ),
  );
}
