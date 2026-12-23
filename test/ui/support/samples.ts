/** Made up objects for tests. */
import type { Application } from '../../../src/api/types.ts';

const HEALTH = ['Healthy', 'Healthy', 'Healthy', 'Progressing', 'Degraded', 'Missing'] as const;
const pick = <T>(values: readonly [T, ...T[]], index: number): T =>
  values[index % values.length] ?? values[0];

/** Many applications as the list of the API server has them. */
export const manyApplications = (count: number): Application[] =>
  Array.from({ length: count }, (_, index) => ({
    metadata: {
      name: `app-${String(index).padStart(4, '0')}`,
      namespace: 'argocd',
      creationTimestamp: '2026-03-01T08:00:00Z',
      labels: { team: `team-${index % 17}`, tier: pick(['front', 'back'], index) },
    },
    spec: {
      project: `project-${index % 23}`,
      source: {
        repoURL: `https://git.example.com/team-${index % 17}/apps.git`,
        path: `apps/${index}`,
        targetRevision: 'main',
      },
      destination: { name: pick(['east', 'west', 'north'], index), namespace: `space-${index % 211}` },
      ...(index % 3 === 0 ? { syncPolicy: { automated: { prune: true } } } : {}),
    },
    status: {
      sync: {
        status: index % 5 === 0 ? 'OutOfSync' : 'Synced',
        revision: '47e2a1b3c4d5e6f708192a3b4c5d6e7f80910213',
      },
      health: { status: pick(HEALTH, index) },
      summary: { images: [`registry.example.com/app:${index}`] },
    },
  }));
