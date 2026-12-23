/** Settings from files, for the commands that check them before anyone uses them. */
import { sleep } from '../../../async.ts';
import { ArgoError } from '../../../errors.ts';
import { parseSelector } from '../../../kube/selector.ts';
import { type KubernetesObject, nameOf } from '../../../kube/types.ts';
import {
  base64,
  decodeYaml,
  mapOf,
  type Shape,
  struct,
  text as textShape,
} from '../../../settings/go-decode.ts';
import {
  type ObjectSource,
  type Selection,
  type SettingsKind,
  SettingsManager,
} from '../../../settings/index.ts';
import type { Cli } from '../../cli.ts';
import { openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { CliLog } from '../../log.ts';
import { bool, text } from '../../parser/flags.ts';
import { CONFIG_MAPS, SECRETS } from './common.ts';

/** The flags that say where the settings are. */
export const settingsFlags = {
  ...kubeFlags,
  'argocd-cm-path': text({ usage: 'Path to local argocd-cm.yaml file' }),
  'argocd-secret-path': text({ usage: 'Path to local argocd-secret.yaml file' }),
  'load-cluster-settings': bool({
    usage:
      'Indicates that config map and secret should be loaded from cluster unless local file path is provided',
  }),
};

/** Settings, and what the code that reads them writes to the log. */
export interface CheckedSettings {
  readonly settings: SettingsManager;
  readonly log: CliLog;
  /** Runs a function and returns all that it has logged, also at the debug level. */
  collectLogs(run: () => void): string;
}

/** Reads the settings that the flags choose. Closed at the end of the command. */
export async function openSettings(cli: Cli): Promise<CheckedSettings> {
  const flags = cli.valuesOf(settingsFlags);
  const objects = [await mainConfigMap(cli, flags), await mainSecret(cli, flags)];
  let collected: string[] | undefined;
  const write = (line: string): void => {
    if (collected === undefined) cli.io.stderr.write(line);
    else collected.push(line);
  };
  const log = new CliLog({ write, env: cli.env, isTerminal: false }, cli.log);
  const source = fixedObjects(objects.map(asSettings));
  const settings = cli.use(await SettingsManager.open(source, { logger: log, signal: cli.signal }));
  return {
    settings,
    log,
    collectLogs(run) {
      const lines: string[] = [];
      collected = lines;
      log.setLevel('debug');
      try {
        run();
      } finally {
        log.setLevel('fatal');
        collected = undefined;
      }
      return lines.join('');
    },
  };
}

type Files = ReturnType<typeof filesOf>;
const filesOf = (cli: Cli) => cli.valuesOf(settingsFlags);

const META = struct('v1.ObjectMeta', {
  name: textShape,
  labels: mapOf(textShape),
  annotations: mapOf(textShape),
});

async function mainConfigMap(cli: Cli, flags: Files): Promise<KubernetesObject> {
  const file = flags['argocd-cm-path'];
  if (file !== '') return readTyped(cli, file, 'ConfigMap', textShape);
  if (flags['load-cluster-settings']) return readLive(cli, 'ConfigMap', 'argocd-cm');
  throw new ArgoError(
    'INVALID_ARGUMENT',
    'either --argocd-cm-path must be provided or --load-cluster-settings must be set to true',
  );
}

async function mainSecret(cli: Cli, flags: Files): Promise<KubernetesObject> {
  const file = flags['argocd-secret-path'];
  if (file !== '') return readTyped(cli, file, 'Secret', base64);
  if (flags['load-cluster-settings']) return readLive(cli, 'Secret', 'argocd-secret');
  const placeholder = Buffer.from('test').toString('base64');
  return {
    metadata: { name: 'argocd-secret' },
    data: { 'admin.password': placeholder, 'server.secretkey': placeholder },
  };
}

function readLive(cli: Cli, kind: SettingsKind, name: string): Promise<KubernetesObject> {
  const { client, namespace } = openKube(cli);
  const type = kind === 'Secret' ? SECRETS : CONFIG_MAPS;
  return client.get(type, name, { namespace, signal: cli.signal });
}

/** Reads a file as the API server would do, so values of a wrong type are an error. */
async function readTyped(
  cli: Cli,
  file: string,
  kind: SettingsKind,
  values: Shape<string>,
): Promise<KubernetesObject> {
  const object = decodeYaml(
    await cli.readFile(file),
    struct(`v1.${kind}`, { metadata: META, data: mapOf(values) }),
  );
  if (object === undefined) throw new ArgoError('INVALID_ARGUMENT', `the file ${file} has no ${kind}`);
  const { name = '', labels, annotations } = object.metadata ?? {};
  return {
    kind,
    metadata: {
      name,
      labels: Object.fromEntries(labels ?? []),
      annotations: Object.fromEntries(annotations ?? []),
    },
    data: Object.fromEntries(object.data ?? []),
  };
}

const asSettings = (object: KubernetesObject, index: number): KubernetesObject => ({
  apiVersion: 'v1',
  ...object,
  kind: index === 0 ? 'ConfigMap' : 'Secret',
  metadata: {
    ...object.metadata,
    namespace: 'default',
    labels: { ...object.metadata?.labels, 'app.kubernetes.io/part-of': 'argocd' },
  },
});

/** A source that has the given objects and never changes. */
function fixedObjects(objects: readonly KubernetesObject[]): ObjectSource {
  const refuse = async (): Promise<never> => {
    throw new ArgoError('UNIMPLEMENTED', 'these settings cannot change');
  };
  return {
    namespace: 'default',
    async get(kind, name) {
      const found = objects.find((object) => object.kind === kind && nameOf(object) === name);
      if (found) return found;
      throw new ArgoError('NOT_FOUND', `${kind.toLowerCase()} "${name}" not found`);
    },
    create: refuse,
    update: refuse,
    delete: refuse,
    async *watch(kind, { labelSelector = '' }: Selection, signal) {
      const selector = parseSelector(labelSelector);
      const isSelected = ({ metadata }: KubernetesObject) => selector.matches(metadata?.labels ?? {});
      yield {
        type: 'SYNC',
        objects: objects.filter((object) => object.kind === kind && isSelected(object)),
      };
      while (!signal.aborted) await sleep(FOREVER, signal).catch(() => undefined);
    },
  };
}

/** The longest time that a timer can have. */
const FOREVER = 2 ** 31 - 1;
