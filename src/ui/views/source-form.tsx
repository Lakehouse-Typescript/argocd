/** Edits one source of an application: where the manifests come from and how they are made. */
import type { ComponentChildren } from 'preact';
import type {
  Application,
  ApplicationSource,
  ApplicationSourceHelm,
  ApplicationSourceKustomize,
  ApplicationSourcePlugin,
  HelmParameter,
} from '../../api/types.ts';
import { errorMessage } from '../../errors.ts';
import { parseJson, stringifyJson } from '../../json/index.ts';
import type { ParameterAnnouncement, RepoAppDetailsResponse } from '../../repo/types.ts';
import { api } from '../browser.tsx';
import { useCharts, useDirectories, useRepositories, useRevisions } from '../data.tsx';
import { useDelayed, useLoaded } from '../hooks.tsx';
import { path } from '../lib/request.ts';
import { kindOf, type SourceKind, type SourceTool, tidySource, toolByType, toolOf } from '../lib/spec.ts';
import { Choice, Spinner } from '../parts/controls.tsx';
import { Notice } from '../parts/feedback.tsx';
import {
  CheckField,
  FieldGroup,
  PairsEditor,
  RowsEditor,
  SelectField,
  TextArea,
  TextField,
  TextsEditor,
} from '../parts/form.tsx';

/** What the forms need to know about the application that a source belongs to. */
export interface SourceContext {
  readonly project: string;
  /** The application when it exists already. */
  readonly application?: Application | undefined;
  /** The position of the source. */
  readonly index: number;
}

type Change = (source: ApplicationSource) => void;

export function SourceForm({
  source,
  context,
  onChange,
}: {
  source: ApplicationSource;
  context: SourceContext;
  onChange: Change;
}) {
  const details = useSourceDetails(source, context);
  const detected = toolByType(details.data?.type);
  const chosen = toolOf(source);
  const tool = chosen ?? detected;
  return (
    <div class="stack">
      <PlaceFields source={source} context={context} onChange={onChange} />
      {source.chart === undefined && (
        <SelectField
          label="Manifests are made by"
          value={chosen ?? ''}
          options={[
            {
              value: '',
              label: detected ? `What fits the files (${TOOL_LABELS[detected]})` : 'What fits the files',
            },
            ...(Object.keys(TOOL_LABELS) as SourceTool[]).map((value) => ({
              value,
              label: TOOL_LABELS[value],
            })),
          ]}
          onChange={(value) => {
            const { helm: _h, kustomize: _k, directory: _d, plugin: _p, ...rest } = source;
            onChange(value === '' ? rest : { ...rest, [value]: source[value as SourceTool] ?? {} });
          }}
        />
      )}
      {details.isLoading &&
        details.data === undefined &&
        details.error === undefined &&
        source.repoURL !== '' && (
          <p class="inline muted">
            <Spinner /> Reading the source…
          </p>
        )}
      {details.error !== undefined && (
        <Notice severity="warning" title="The source cannot be read">
          <span class="long-text">{errorMessage(details.error)}</span>
        </Notice>
      )}
      {tool === 'helm' && <HelmFields source={source} details={details.data} onChange={onChange} />}
      {tool === 'kustomize' && <KustomizeFields source={source} details={details.data} onChange={onChange} />}
      {tool === 'directory' && <DirectoryFields source={source} onChange={onChange} />}
      {tool === 'plugin' && <PluginFields source={source} details={details.data} onChange={onChange} />}
    </div>
  );
}

const TOOL_LABELS: Readonly<Record<SourceTool, string>> = {
  helm: 'Helm',
  kustomize: 'Kustomize',
  directory: 'Plain manifests',
  plugin: 'Plugin',
};

/** Asks the repository server what it finds at a source. */
function useSourceDetails(source: ApplicationSource, { project, application, index }: SourceContext) {
  const text = useDelayed(stringifyJson(tidySource(source)), 600);
  return useLoaded<RepoAppDetailsResponse | undefined>(
    async (signal) => {
      const wanted = parseJson(text) as ApplicationSource;
      const isPlace =
        wanted.chart !== undefined || Boolean(wanted.path) || wanted.repoURL.startsWith('oci://');
      if (!wanted.repoURL || !isPlace || !project) return undefined;
      if (wanted.chart !== undefined && !wanted.targetRevision) return undefined;
      return api.post<RepoAppDetailsResponse>(
        path`/v1/repositories/${wanted.repoURL}/appdetails`,
        {
          source: wanted,
          appName: application?.metadata.name ?? '',
          appProject: project,
          sourceIndex: index,
        },
        { signal },
      );
    },
    [text, project],
    `${source.repoURL} ${source.chart ?? source.path}`,
  );
}

const KIND_OPTIONS: readonly { value: SourceKind; label: string }[] = [
  { value: 'git', label: 'Git' },
  { value: 'helm', label: 'Helm chart' },
  { value: 'oci', label: 'OCI' },
];

function PlaceFields({
  source,
  context,
  onChange,
}: {
  source: ApplicationSource;
  context: SourceContext;
  onChange: Change;
}) {
  const kind = kindOf(source);
  const place = {
    repoURL: source.repoURL,
    chart: source.chart,
    revision: source.targetRevision,
    project: context.project,
  };
  const repositories = useRepositories();
  const revisions = useRevisions(place);
  const charts = useCharts(place);
  const directories = useDirectories(place);
  const suggested = repositories
    .filter(({ type = 'git' }) => (type === 'helm') === (kind === 'helm') || kind === 'oci')
    .flatMap(({ repo }) => repo ?? []);
  const changeKind = (next: SourceKind): void => {
    const { chart: _, path: directory = '', helm, ...rest } = source;
    const address = source.repoURL.replace(/^oci:\/\//, '');
    if (next === 'helm')
      onChange({ repoURL: address, chart: '', targetRevision: '', ...(helm ? { helm } : {}) });
    else
      onChange({
        ...rest,
        path: directory,
        ...(helm ? { helm } : {}),
        repoURL: next === 'oci' ? `oci://${address}` : address,
      });
  };
  return (
    <>
      <Choice label="Kind of repository" value={kind} options={KIND_OPTIONS} onChange={changeKind} />
      <TextField
        label="Repository"
        placeholder={
          kind === 'oci' ? 'oci://registry.example.com/team/app' : 'https://example.com/team/app.git'
        }
        value={source.repoURL}
        suggestions={suggested}
        onChange={(repoURL) => onChange({ ...source, repoURL })}
      />
      <div class="field-row">
        {kind === 'helm' && (
          <TextField
            label="Chart"
            value={source.chart ?? ''}
            suggestions={charts.flatMap(({ name }) => name ?? [])}
            onChange={(chart) => onChange({ ...source, chart })}
          />
        )}
        <TextField
          label={kind === 'helm' ? 'Version' : 'Revision'}
          hint={kind === 'helm' ? 'A version or a range such as 1.2.*' : undefined}
          placeholder={kind === 'helm' ? '1.2.3' : 'HEAD'}
          value={source.targetRevision ?? ''}
          suggestions={revisions}
          onChange={(targetRevision) => onChange({ ...source, targetRevision })}
        />
        {kind !== 'helm' && (
          <TextField
            label="Path"
            hint={
              kind === 'git' && source.ref
                ? 'Not needed when other sources only read files from here'
                : undefined
            }
            placeholder="deploy/production"
            value={source.path ?? ''}
            suggestions={directories.flatMap((item) => item.path ?? [])}
            onChange={(directory) => onChange({ ...source, path: directory })}
          />
        )}
      </div>
    </>
  );
}

function HelmFields({
  source,
  details,
  onChange,
}: {
  source: ApplicationSource;
  details: RepoAppDetailsResponse | undefined;
  onChange: Change;
}) {
  const helm = source.helm ?? {};
  const chart = details?.helm;
  const change = (changes: ApplicationSourceHelm): void =>
    onChange({ ...source, helm: { ...helm, ...changes } });
  const defaults = new Map(chart?.parameters?.map(({ name = '', value = '' }) => [name, value]));
  return (
    <>
      <div class="field-row">
        <TextField
          label="Release name"
          placeholder="Name of the application"
          value={helm.releaseName ?? ''}
          onChange={(releaseName) => change({ releaseName })}
        />
        <TextField
          label="Namespace for templates"
          placeholder="Namespace of the destination"
          value={helm.namespace ?? ''}
          onChange={(namespace) => change({ namespace })}
        />
      </div>
      <TextsEditor
        title="Values files"
        hint="Later files win. A path that starts with $name reads from the source with that name."
        itemName="values file"
        label="File"
        value={helm.valueFiles}
        suggestions={chart?.valueFiles ?? []}
        onChange={(valueFiles) => change({ valueFiles })}
      />
      <RowsEditor<HelmParameter>
        title="Parameters"
        hint={
          defaults.size > 0
            ? `They win over all values. The chart knows ${defaults.size}; the field offers their names.`
            : 'They win over all values.'
        }
        rows={helm.parameters ?? []}
        empty={{ name: '', value: '' }}
        itemName="parameter"
        onChange={(parameters) => change({ parameters: [...parameters] })}
        columns={[
          {
            label: 'Name',
            render: (row, set, attributes) => (
              <input
                {...attributes}
                type="text"
                list="helm-parameters"
                spellcheck={false}
                value={row.name ?? ''}
                onInput={(event) => set({ ...row, name: event.currentTarget.value })}
              />
            ),
          },
          {
            label: 'Value',
            render: (row, set, attributes) => (
              <input
                {...attributes}
                type="text"
                spellcheck={false}
                placeholder={defaults.get(row.name ?? '')}
                value={row.value ?? ''}
                onInput={(event) => set({ ...row, value: event.currentTarget.value })}
              />
            ),
          },
          {
            label: 'Text',
            grow: 0,
            render: (row, set, attributes) => (
              <input
                {...attributes}
                type="checkbox"
                title="Always pass it as text"
                checked={row.forceString ?? false}
                onChange={(event) => set({ ...row, forceString: event.currentTarget.checked })}
              />
            ),
          },
        ]}
      />
      <datalist id="helm-parameters">
        {[...defaults.keys()].slice(0, 500).map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      {helm.valuesObject === undefined ? (
        <TextArea
          label="Values"
          hint="YAML that wins over the files"
          rows={7}
          value={helm.values ?? ''}
          onChange={(values) => change({ values })}
        />
      ) : (
        <p class="muted">The values are written as an object. Edit them as YAML.</p>
      )}
      {chart?.values && (
        <details class="more">
          <summary>Default values of the chart</summary>
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: long texts have to scroll with the keyboard. */}
          <pre class="plain-code" tabIndex={0}>
            {chart.values}
          </pre>
        </details>
      )}
      <RowsEditor
        title="Parameters from files"
        rows={helm.fileParameters ?? []}
        empty={{ name: '', path: '' }}
        itemName="file parameter"
        onChange={(fileParameters) => change({ fileParameters: [...fileParameters] })}
        columns={[
          {
            label: 'Name',
            render: (row, set, attributes) => (
              <input
                {...attributes}
                type="text"
                spellcheck={false}
                value={row.name ?? ''}
                onInput={(event) => set({ ...row, name: event.currentTarget.value })}
              />
            ),
          },
          {
            label: 'File',
            render: (row, set, attributes) => (
              <input
                {...attributes}
                type="text"
                spellcheck={false}
                value={row.path ?? ''}
                onInput={(event) => set({ ...row, path: event.currentTarget.value })}
              />
            ),
          },
        ]}
      />
      <div class="check-grid">
        <CheckField
          label="Skip CRDs"
          checked={helm.skipCrds ?? false}
          onChange={(skipCrds) => change({ skipCrds })}
        />
        <CheckField
          label="Skip tests"
          checked={helm.skipTests ?? false}
          onChange={(skipTests) => change({ skipTests })}
        />
        <CheckField
          label="Skip schema validation"
          checked={helm.skipSchemaValidation ?? false}
          onChange={(skipSchemaValidation) => change({ skipSchemaValidation })}
        />
        <CheckField
          label="Ignore missing values files"
          checked={helm.ignoreMissingValueFiles ?? false}
          onChange={(ignoreMissingValueFiles) => change({ ignoreMissingValueFiles })}
        />
        <CheckField
          label="Pass credentials to all domains"
          checked={helm.passCredentials ?? false}
          onChange={(passCredentials) => change({ passCredentials })}
        />
      </div>
    </>
  );
}

function KustomizeFields({
  source,
  details,
  onChange,
}: {
  source: ApplicationSource;
  details: RepoAppDetailsResponse | undefined;
  onChange: Change;
}) {
  const kustomize = source.kustomize ?? {};
  const change = (changes: ApplicationSourceKustomize): void =>
    onChange({ ...source, kustomize: { ...kustomize, ...changes } });
  return (
    <>
      <div class="field-row">
        <TextField
          label="Name prefix"
          value={kustomize.namePrefix ?? ''}
          onChange={(namePrefix) => change({ namePrefix })}
        />
        <TextField
          label="Name suffix"
          value={kustomize.nameSuffix ?? ''}
          onChange={(nameSuffix) => change({ nameSuffix })}
        />
        <TextField
          label="Namespace"
          value={kustomize.namespace ?? ''}
          onChange={(namespace) => change({ namespace })}
        />
        <TextField
          label="Kustomize version"
          value={kustomize.version ?? ''}
          onChange={(version) => change({ version })}
        />
      </div>
      <TextsEditor
        title="Images"
        hint="name:tag, name@digest, or old-name=new-name:tag"
        itemName="image"
        label="Image"
        value={kustomize.images}
        suggestions={details?.kustomize?.images ?? []}
        onChange={(images) => change({ images })}
      />
      <RowsEditor
        title="Replicas"
        rows={kustomize.replicas ?? []}
        empty={{ name: '', count: 1 }}
        itemName="number of replicas"
        onChange={(replicas) => change({ replicas: [...replicas] })}
        columns={[
          {
            label: 'Resource',
            render: (row, set, attributes) => (
              <input
                {...attributes}
                type="text"
                spellcheck={false}
                value={row.name}
                onInput={(event) => set({ ...row, name: event.currentTarget.value })}
              />
            ),
          },
          {
            label: 'Replicas',
            render: (row, set, attributes) => (
              <input
                {...attributes}
                type="number"
                min={0}
                value={String(row.count)}
                onInput={(event) =>
                  set({ ...row, count: Math.trunc(Number(event.currentTarget.value)) || 0 })
                }
              />
            ),
          },
        ]}
      />
      <PairsEditor
        title="Labels for all resources"
        itemName="label"
        value={kustomize.commonLabels}
        onChange={(commonLabels) => change({ commonLabels })}
      />
      <PairsEditor
        title="Annotations for all resources"
        itemName="annotation"
        value={kustomize.commonAnnotations}
        onChange={(commonAnnotations) => change({ commonAnnotations })}
      />
      <TextsEditor
        title="Components"
        itemName="component"
        label="Directory"
        value={kustomize.components}
        onChange={(components) => change({ components })}
      />
      {(kustomize.patches?.length ?? 0) > 0 && (
        <p class="muted">There are {kustomize.patches?.length} patches. Edit them as YAML.</p>
      )}
      <div class="check-grid">
        <CheckField
          label="Leave selectors alone"
          hint="Labels are not added to selectors"
          checked={kustomize.labelWithoutSelector ?? false}
          onChange={(labelWithoutSelector) => change({ labelWithoutSelector })}
        />
        <CheckField
          label="Replace existing labels"
          checked={kustomize.forceCommonLabels ?? false}
          onChange={(forceCommonLabels) => change({ forceCommonLabels })}
        />
        <CheckField
          label="Replace existing annotations"
          checked={kustomize.forceCommonAnnotations ?? false}
          onChange={(forceCommonAnnotations) => change({ forceCommonAnnotations })}
        />
      </div>
    </>
  );
}

function DirectoryFields({ source, onChange }: { source: ApplicationSource; onChange: Change }) {
  const directory = source.directory ?? {};
  const { jsonnet = {} } = directory;
  const change = (changes: typeof directory): void =>
    onChange({ ...source, directory: { ...directory, ...changes } });
  return (
    <>
      <CheckField
        label="Include directories below"
        checked={directory.recurse ?? false}
        onChange={(recurse) => change({ recurse })}
      />
      <div class="field-row">
        <TextField
          label="Only files that match"
          placeholder="{*.yaml,*.yml}"
          value={directory.include ?? ''}
          onChange={(include) => change({ include })}
        />
        <TextField
          label="No files that match"
          placeholder="test-*"
          value={directory.exclude ?? ''}
          onChange={(exclude) => change({ exclude })}
        />
      </div>
      <details class="more" open={(jsonnet.extVars?.length ?? 0) + (jsonnet.tlas?.length ?? 0) > 0}>
        <summary>Jsonnet</summary>
        <div class="stack">
          <JsonnetVariables
            title="Arguments of the top level"
            itemName="argument"
            value={jsonnet.tlas}
            onChange={(tlas) => change({ jsonnet: { ...jsonnet, tlas } })}
          />
          <JsonnetVariables
            title="External variables"
            itemName="variable"
            value={jsonnet.extVars}
            onChange={(extVars) => change({ jsonnet: { ...jsonnet, extVars } })}
          />
        </div>
      </details>
    </>
  );
}

type Variable = NonNullable<
  NonNullable<NonNullable<ApplicationSource['directory']>['jsonnet']>['tlas']
>[number];

const JsonnetVariables = ({
  title,
  itemName,
  value = [],
  onChange,
}: {
  title: string;
  itemName: string;
  value: readonly Variable[] | undefined;
  onChange: (value: Variable[]) => void;
}) => (
  <RowsEditor<Variable>
    title={title}
    rows={value}
    empty={{ name: '', value: '' }}
    itemName={itemName}
    onChange={(rows) => onChange([...rows])}
    columns={[
      ...nameAndValue,
      {
        label: 'Code',
        grow: 0,
        render: (row, set, attributes) => (
          <input
            {...attributes}
            type="checkbox"
            title="The value is code, not text"
            checked={row.code ?? false}
            onChange={(event) => set({ ...row, code: event.currentTarget.checked })}
          />
        ),
      },
    ]}
  />
);

/** Columns for rows with a name and a value. */
const nameAndValue: readonly {
  label: string;
  render: <T extends { name: string; value: string }>(
    row: T,
    set: (row: T) => void,
    attributes: { 'aria-label': string },
  ) => ComponentChildren;
}[] = [
  {
    label: 'Name',
    render: (row, set, attributes) => (
      <input
        {...attributes}
        type="text"
        spellcheck={false}
        value={row.name}
        onInput={(event) => set({ ...row, name: event.currentTarget.value })}
      />
    ),
  },
  {
    label: 'Value',
    render: (row, set, attributes) => (
      <input
        {...attributes}
        type="text"
        spellcheck={false}
        value={row.value}
        onInput={(event) => set({ ...row, value: event.currentTarget.value })}
      />
    ),
  },
];

function PluginFields({
  source,
  details,
  onChange,
}: {
  source: ApplicationSource;
  details: RepoAppDetailsResponse | undefined;
  onChange: Change;
}) {
  const plugin = source.plugin ?? {};
  const plugins = useLoaded(
    (signal) => api.get<{ plugins?: { name?: string }[] }>('/v1/settings/plugins', { signal }),
    [],
  );
  const change = (changes: ApplicationSourcePlugin): void =>
    onChange({ ...source, plugin: { ...plugin, ...changes } });
  return (
    <>
      <TextField
        label="Plugin"
        hint="Empty lets the plugins look at the files"
        value={plugin.name ?? ''}
        suggestions={(plugins.data?.plugins ?? []).flatMap(({ name }) => name ?? [])}
        onChange={(name) => change({ name })}
      />
      <RowsEditor
        title="Environment"
        rows={plugin.env ?? []}
        empty={{ name: '', value: '' }}
        itemName="variable"
        columns={nameAndValue}
        onChange={(env) => change({ env: [...env] })}
      />
      <PluginParameters
        announced={details?.plugin?.parametersAnnouncement ?? []}
        parameters={plugin.parameters ?? []}
        onChange={(parameters) => change({ parameters })}
      />
    </>
  );
}

type PluginParameter = NonNullable<ApplicationSourcePlugin['parameters']>[number];

/** Parameters that a plugin has announced, and others that the source sets. */
function PluginParameters({
  announced,
  parameters,
  onChange,
}: {
  announced: readonly ParameterAnnouncement[];
  parameters: readonly PluginParameter[];
  onChange: (parameters: PluginParameter[]) => void;
}) {
  const known = new Set(announced.map(({ name }) => name));
  const all: readonly ParameterAnnouncement[] = [
    ...announced,
    ...parameters
      .filter(({ name }) => !known.has(name))
      .map((parameter) => ({
        ...parameter,
        collectionType: parameter.map ? 'map' : parameter.array ? 'array' : 'string',
      })),
  ];
  if (all.length === 0) return null;
  const set = (next: PluginParameter): void =>
    onChange([...parameters.filter(({ name }) => name !== next.name), next]);
  return (
    <FieldGroup title="Parameters">
      {all.map((announcement) => {
        const { name = '', title, tooltip, required, collectionType } = announcement;
        const current = parameters.find((parameter) => parameter.name === name);
        const label = `${title || name}${required ? ' (required)' : ''}`;
        if (collectionType === 'map')
          return (
            <PairsEditor
              key={name}
              title={label}
              hint={tooltip}
              itemName="entry"
              value={current?.map ?? announcement.map}
              onChange={(map) => set({ name, map })}
            />
          );
        if (collectionType === 'array')
          return (
            <TextsEditor
              key={name}
              title={label}
              hint={tooltip}
              itemName="value"
              value={current?.array ?? announcement.array}
              onChange={(array) => set({ name, array })}
            />
          );
        return (
          <TextField
            key={name}
            label={label}
            hint={tooltip}
            placeholder={announcement.string}
            value={current?.string ?? ''}
            onChange={(string) => set({ name, string })}
          />
        );
      })}
    </FieldGroup>
  );
}
