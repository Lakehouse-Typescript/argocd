/** The settings of an application. */
import type { Application, Info } from '../../api/types.ts';
import { api, base, settings } from '../browser.tsx';
import { useCan } from '../hooks.tsx';
import { rbacName } from '../lib/application.ts';
import { path, queryString } from '../lib/request.ts';
import { problemOf, tidyApplication } from '../lib/spec.ts';
import { CopyButton } from '../parts/controls.tsx';
import { FieldGroup, PairsEditor, RowsEditor, TextField, textColumn } from '../parts/form.tsx';
import { ObjectEditor } from './object-editor.tsx';
import { SpecForm } from './spec-form.tsx';

export function ConfigurationTab({
  application,
  onSaved,
}: {
  application: Application;
  onSaved: (application: Application) => void;
}) {
  const { name = '', namespace } = application.metadata;
  const url = path`/v1/applications/${name}`;
  return (
    <ObjectEditor
      kind="Application"
      object={application}
      canEdit={useCan('applications', 'update', rbacName(application)) ?? true}
      tidy={tidyApplication}
      problemOf={problemOf}
      load={() => api.get<Application>(url, { query: { appNamespace: namespace } })}
      save={(changed) => api.put<Application>(url, changed)}
      onSaved={onSaved}
      form={(current, onChange) => <Form application={current} onChange={onChange} />}
    />
  );
}

function Form({
  application,
  onChange,
}: {
  application: Application;
  onChange: (application: Application) => void;
}) {
  const { metadata, spec } = application;
  const setSpec = (changes: Partial<Application['spec']>): void =>
    onChange({ ...application, spec: { ...spec, ...changes } });
  return (
    <>
      <SpecForm
        spec={spec}
        application={application}
        onChange={(next) => onChange({ ...application, spec: next })}
      />
      <section class="card stack" aria-labelledby="labels-heading">
        <h3 id="labels-heading">Labels and notes</h3>
        <PairsEditor
          title="Labels"
          itemName="label"
          value={metadata.labels}
          onChange={(labels) => onChange({ ...application, metadata: { ...metadata, labels } })}
        />
        <PairsEditor
          title="Annotations"
          itemName="annotation"
          value={metadata.annotations}
          onChange={(annotations) => onChange({ ...application, metadata: { ...metadata, annotations } })}
        />
        <InfoEditor info={spec.info ?? []} onChange={(info) => setSpec({ info })} />
        <FieldGroup title="History">
          <TextField
            label="Deployments to remember"
            type="number"
            placeholder="10"
            value={spec.revisionHistoryLimit === undefined ? '' : String(spec.revisionHistoryLimit)}
            onChange={(value) => {
              const { revisionHistoryLimit: _, ...rest } = spec;
              const limit = Math.max(0, Math.trunc(Number(value)) || 0);
              onChange({
                ...application,
                spec: value === '' ? rest : { ...rest, revisionHistoryLimit: limit },
              });
            }}
          />
        </FieldGroup>
      </section>
      {settings().statusBadgeEnabled && <StatusBadge application={application} />}
    </>
  );
}

const InfoEditor = ({ info, onChange }: { info: readonly Info[]; onChange: (info: Info[]) => void }) => (
  <RowsEditor<Info>
    title="Information for people"
    hint="Shown to everybody who opens the application, such as whom to ask"
    rows={info}
    empty={{ name: '', value: '' }}
    itemName="note"
    onChange={(rows) => onChange([...rows])}
    columns={[textColumn('name', 'Name'), textColumn('value', 'Value')]}
  />
);

/** A picture of the state for other pages, such as the start page of a repository. */
function StatusBadge({ application: { metadata, spec } }: { application: Application }) {
  const { name = '', namespace } = metadata;
  const { statusBadgeRootUrl, controllerNamespace, appsInAnyNamespaceEnabled } = settings();
  const root = statusBadgeRootUrl || new URL(base, window.location.href).href;
  const query = queryString({
    name,
    revision: true,
    ...(appsInAnyNamespaceEnabled && namespace !== controllerNamespace ? { namespace } : {}),
  });
  const image = `${root.replace(/\/$/, '')}/api/badge${query}`;
  const page = new URL(`applications/${encodeURIComponent(name)}`, `${root.replace(/\/$/, '')}/`).href;
  return (
    <section class="card stack" aria-labelledby="badge-heading">
      <h3 id="badge-heading">Status badge</h3>
      <p class="inline">
        <img src={`${base}api/badge${query}`} alt={`State of ${name} in ${spec.project}`} height={20} />
        <CopyButton text={`[![${name}](${image})](${page})`} label="Copy as Markdown" />
        <CopyButton text={image} label="Copy the address of the picture" />
      </p>
    </section>
  );
}
