/** What a sync would change in the cluster, for all resources of an application. */
import { useMemo, useState } from 'preact/hooks';
import type { Application, ResourceDiff } from '../../api/types.ts';
import type { ManagedResourcesResponse } from '../../rpc/messages.ts';
import { api, preferences, setParameters } from '../browser.tsx';
import { useLoaded, useStore } from '../hooks.tsx';
import { countChanges, diffLines } from '../lib/diff.ts';
import { comparedManifests } from '../lib/manifest.ts';
import { path } from '../lib/request.ts';
import { resourceKey } from '../lib/resource-tree.ts';
import { DiffOptions, DiffView } from '../parts/code.tsx';
import { Button } from '../parts/controls.tsx';
import { Await, Empty } from '../parts/feedback.tsx';

interface Change {
  readonly key: string;
  readonly title: string;
  readonly kind: string;
  readonly namespace: string;
  readonly before: string;
  readonly after: string;
  readonly added: number;
  readonly removed: number;
}

function changeOf(resource: ResourceDiff, hasManagedFields: boolean): Change | undefined {
  if (resource.hook) return undefined;
  const { before, after } = comparedManifests(resource, { hasManagedFields });
  if (before === after) return undefined;
  const { name = '', kind = '', namespace = '' } = resource;
  return {
    key: resourceKey(resource),
    title: name,
    kind,
    namespace,
    before,
    after,
    ...countChanges(diffLines(before, after)),
  };
}

/** Longer applications start with closed comparisons. */
const OPEN_UP_TO = 8;

export function ChangesTab({ application }: { application: Application }) {
  const { name = '', namespace } = application.metadata;
  const { hasManagedFields } = useStore(preferences);
  const loaded = useLoaded(
    (signal) =>
      api.get<ManagedResourcesResponse>(path`/v1/applications/${name}/managed-resources`, {
        query: { appNamespace: namespace },
        signal,
      }),
    [application.status?.reconciledAt],
  );
  const changes = useMemo(
    () => (loaded.data?.items ?? []).flatMap((resource) => changeOf(resource, hasManagedFields) ?? []),
    [loaded.data, hasManagedFields],
  );
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const areOpen = changes.length <= OPEN_UP_TO;
  const toggle = (key: string): void => {
    const next = new Set(toggled);
    if (!next.delete(key)) next.add(key);
    setToggled(next);
  };
  return (
    <div class="stack">
      <Await loaded={loaded} what="the changes">
        {() =>
          changes.length === 0 ? (
            <Empty icon="check" title="Nothing would change">
              The cluster has what the source describes.
            </Empty>
          ) : (
            <>
              <div class="changes-head">
                <p>
                  A sync changes <strong>{changes.length}</strong>{' '}
                  {changes.length === 1 ? 'resource' : 'resources'}. Red lines are in the cluster, green lines
                  take their place.
                </p>
                <DiffOptions />
              </div>
              {changes.map((change) => {
                const isOpen = areOpen !== toggled.has(change.key);
                return (
                  <section key={change.key} class="change" aria-label={`${change.kind} ${change.title}`}>
                    <header>
                      <button
                        type="button"
                        class="change-title"
                        aria-expanded={isOpen}
                        onClick={() => toggle(change.key)}
                      >
                        <span class="muted">{change.kind}</span> <strong>{change.title}</strong>
                        {change.namespace && <span class="muted"> in {change.namespace}</span>}
                      </button>
                      <span class="change-count">
                        <ChangeWord change={change} />
                      </span>
                      <Button
                        look="quiet"
                        onClick={() =>
                          setParameters({ page: undefined, node: `${change.key}/0`, tab: 'diff' })
                        }
                      >
                        Open
                      </Button>
                      <Button look="quiet" onClick={() => setParameters({ deploy: change.key })}>
                        Sync
                      </Button>
                    </header>
                    {isOpen && (
                      <DiffView
                        label={`${change.kind} ${change.title}`}
                        before={change.before}
                        after={change.after}
                      />
                    )}
                  </section>
                );
              })}
            </>
          )
        }
      </Await>
    </div>
  );
}

function ChangeWord({ change: { before, after, added, removed } }: { change: Change }) {
  if (before === '') return <span class="count-added">is created</span>;
  if (after === '') return <span class="count-removed">is deleted by a prune</span>;
  return (
    <>
      <span class="count-added">+{added}</span> <span class="count-removed">−{removed}</span>
      <span class="hidden"> lines</span>
    </>
  );
}
