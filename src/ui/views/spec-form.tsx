/** Edits the spec of an application. Used for new applications and for those that exist. */
import type { Application, ApplicationSource, ApplicationSpec, SyncPolicy } from '../../api/types.ts';
import { useClusters, useProjectNames } from '../data.tsx';
import { hasSourceList } from '../lib/application.ts';
import { optionValue, withOption } from '../lib/sync-options.ts';
import { Button, Choice, IconButton } from '../parts/controls.tsx';
import { CheckField, FieldGroup, TextField } from '../parts/form.tsx';
import { SourceForm } from './source-form.tsx';
import { RetryFields, SyncOptionFields } from './sync.tsx';

interface SpecProps {
  spec: ApplicationSpec;
  onChange: (spec: ApplicationSpec) => void;
  /** The application when it exists already. */
  application?: Application | undefined;
}

export function SpecForm({ spec, onChange, application }: SpecProps) {
  return (
    <>
      <GeneralFields spec={spec} onChange={onChange} />
      <SourcesFields spec={spec} onChange={onChange} application={application} />
      <SyncPolicyFields spec={spec} onChange={onChange} />
    </>
  );
}

function GeneralFields({ spec, onChange }: SpecProps) {
  const projects = useProjectNames();
  const clusters = useClusters();
  const { destination } = spec;
  const isByName = destination.name !== undefined;
  const target = destination.name ?? destination.server ?? '';
  const setTarget = (value: string, byName: boolean): void => {
    const { name: _n, server: _s, ...rest } = destination;
    onChange({ ...spec, destination: { ...rest, ...(byName ? { name: value } : { server: value }) } });
  };
  const switchKind = (byName: boolean): void => {
    const cluster = clusters.find(({ name, server }) => target === (isByName ? name : server));
    setTarget((byName ? cluster?.name : cluster?.server) ?? '', byName);
  };
  return (
    <section class="card stack" aria-labelledby="general-heading">
      <h3 id="general-heading">Project and destination</h3>
      <TextField
        label="Project"
        value={spec.project}
        suggestions={projects}
        onChange={(project) => onChange({ ...spec, project })}
      />
      <div class="field-with-choice">
        <TextField
          label="Cluster"
          value={target}
          placeholder={isByName ? 'in-cluster' : 'https://kubernetes.default.svc'}
          suggestions={clusters.flatMap(({ name, server }) => (isByName ? name : server) ?? [])}
          onChange={(value) => setTarget(value, isByName)}
        />
        <Choice<'server' | 'name'>
          label="Cluster by"
          value={isByName ? 'name' : 'server'}
          options={[
            { value: 'server', label: 'Address' },
            { value: 'name', label: 'Name' },
          ]}
          onChange={(value) => switchKind(value === 'name')}
        />
      </div>
      <TextField
        label="Namespace"
        hint="For resources that do not name one"
        value={destination.namespace ?? ''}
        onChange={(namespace) => onChange({ ...spec, destination: { ...destination, namespace } })}
      />
      <CheckField
        label="Create the namespace when it is missing"
        checked={optionValue(spec.syncPolicy?.syncOptions ?? [], 'CreateNamespace') === 'true'}
        onChange={(checked) =>
          onChange({
            ...spec,
            syncPolicy: {
              ...spec.syncPolicy,
              syncOptions: withOption(
                spec.syncPolicy?.syncOptions ?? [],
                'CreateNamespace',
                checked ? 'true' : undefined,
              ),
            },
          })
        }
      />
    </section>
  );
}

const EMPTY_SOURCE: ApplicationSource = { repoURL: '', path: '', targetRevision: 'HEAD' };

function SourcesFields({ spec, onChange, application }: SpecProps) {
  if (spec.sourceHydrator)
    return (
      <section class="card stack">
        <h3>Source</h3>
        <p class="muted">This application uses the source hydrator. Edit it as YAML.</p>
      </section>
    );
  const isList = hasSourceList(spec);
  const sources = isList ? (spec.sources ?? []) : [spec.source ?? EMPTY_SOURCE];
  const { source: _source, sources: _sources, ...rest } = spec;
  const setAll = (next: readonly ApplicationSource[], asList: boolean): void => {
    const [first = EMPTY_SOURCE] = next;
    onChange(asList || next.length > 1 ? { ...rest, sources: [...next] } : { ...rest, source: first });
  };
  return (
    <>
      {sources.map((source, index) => (
        // Sources are known by their position.
        <section key={String(index)} class="card stack" aria-labelledby={`source-heading-${index}`}>
          <div class="card-header">
            <h3 id={`source-heading-${index}`}>
              {sources.length > 1 ? `Source ${index + 1} of ${sources.length}` : 'Source'}
            </h3>
            {sources.length > 1 && (
              <IconButton
                label={`Remove source ${index + 1}`}
                icon="trash"
                onClick={() => setAll(sources.toSpliced(index, 1), isList)}
              />
            )}
          </div>
          <SourceForm
            source={source}
            context={{ project: spec.project, application, index }}
            onChange={(changed) => setAll(sources.with(index, changed), isList)}
          />
          {isList && (
            <div class="field-row">
              <TextField
                label="Reference"
                hint="Other sources read files from here as $reference/path"
                value={source.ref ?? ''}
                onChange={(ref) => setAll(sources.with(index, { ...source, ref }), true)}
              />
              <TextField
                label="Display name"
                value={source.name ?? ''}
                onChange={(name) => setAll(sources.with(index, { ...source, name }), true)}
              />
            </div>
          )}
        </section>
      ))}
      <p>
        <Button icon="add" onClick={() => setAll([...sources, EMPTY_SOURCE], true)}>
          Add another source
        </Button>
      </p>
    </>
  );
}

function SyncPolicyFields({ spec, onChange }: SpecProps) {
  const { syncPolicy = {} } = spec;
  const { automated, syncOptions = [], retry } = syncPolicy;
  const isAutomated = automated !== undefined && automated.enabled !== false;
  const change = (changes: { [K in keyof SyncPolicy]: SyncPolicy[K] | undefined }): void => {
    const next = { ...syncPolicy, ...changes };
    onChange({
      ...spec,
      syncPolicy: Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)),
    });
  };
  const setAutomated = (changes: NonNullable<SyncPolicy['automated']>): void =>
    change({ automated: { ...automated, ...changes } });
  return (
    <section class="card stack" aria-labelledby="policy-heading">
      <h3 id="policy-heading">Sync policy</h3>
      <CheckField
        label="Sync automatically"
        hint="When the source has changed"
        checked={isAutomated}
        onChange={(checked) => {
          const { enabled: _, ...rest } = automated ?? {};
          // Settings that are turned off stay, so that they come back when it is turned on again.
          const isPlain = !Object.values(rest).includes(true);
          if (checked) change({ automated: rest });
          else change({ automated: isPlain ? undefined : { ...rest, enabled: false } });
        }}
      />
      {isAutomated && (
        <div class="check-grid indented">
          <CheckField
            label="Prune"
            hint="Delete what is no longer in the source"
            checked={automated?.prune ?? false}
            onChange={(prune) => setAutomated({ prune })}
          />
          <CheckField
            label="Self-heal"
            hint="Undo changes that are made in the cluster"
            checked={automated?.selfHeal ?? false}
            onChange={(selfHeal) => setAutomated({ selfHeal })}
          />
          <CheckField
            label="Allow empty"
            hint="Also sync when no resource would be left"
            checked={automated?.allowEmpty ?? false}
            onChange={(allowEmpty) => setAutomated({ allowEmpty })}
          />
        </div>
      )}
      <FieldGroup title="Options for every sync">
        <SyncOptionFields options={syncOptions} onChange={(options) => change({ syncOptions: options })} />
      </FieldGroup>
      <RetryFields retry={retry} onChange={(value) => change({ retry: value })} />
    </section>
  );
}
