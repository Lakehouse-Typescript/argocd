/** Manifests from files on the computer of the user. */

import { stat } from 'node:fs/promises';
import type { Application } from '../../../api/types.ts';
import { instanceName, MANIFEST_GENERATE_PATHS_ANNOTATION, sourceOf } from '../../../application/index.ts';
import { ArgoError, wrapError } from '../../../errors.ts';
import { pathError } from '../../../files.ts';
import type { CredentialStore } from '../../../git/askpass.ts';
import { quote } from '../../../gotemplate/strconv.ts';
import { withoutEmpty } from '../../../json/index.ts';
import { annotationOf, gvkOf, type KubernetesObject, nameOf, namespaceOf } from '../../../kube/types.ts';
import type { messages } from '../../../rpc/index.ts';
import type { Cli } from '../../cli.ts';
import type { ApiClient } from '../../client.ts';
import { type AppName, appService } from './common.ts';
import { isSecret, objectsOf } from './objects.ts';

/** Where the files are. */
export interface LocalFiles {
  /** The directory of the application. */
  readonly path: string;
  /** The root of its repository; nothing outside of it is read. */
  readonly root: string;
  /** The settings of the server, if they are known. */
  readonly settings?: messages.Settings;
}

/** Generates the manifests of an application from local files, here and not on the server. */
export async function loadLocalManifests(
  cli: Cli,
  client: ApiClient,
  app: Application,
  files: LocalFiles,
): Promise<string[]> {
  const { generateManifests } = await import('../../../repo/index.ts');
  const { credentialContext } = await import('../../../git/creds.ts');
  const { spec, metadata } = app;
  const { name = '', server = '' } = spec.destination;
  const [settings, cluster, { project }] = await Promise.all([
    files.settings ?? client.service('cluster.SettingsService').get({}, { signal: cli.signal }),
    client.service('cluster.ClusterService').get({ name, server }, { signal: cli.signal }),
    client
      .service('project.ProjectService')
      .getDetailedProject({ name: spec.project }, { signal: cli.signal }),
  ]);
  const source = sourceOf(spec);
  const request = {
    repo: { repo: source.repoURL },
    applicationSource: source,
    appName: instanceName(app, settings.controllerNamespace ?? ''),
    ...withoutEmpty({
      appLabelKey: settings.appLabelKey,
      namespace: spec.destination.namespace,
      kustomizeOptions: settings.kustomizeOptions,
      kubeVersion: cluster.info?.serverVersion,
      apiVersions: cluster.info?.apiVersions,
      trackingMethod: settings.trackingMethod,
      projectName: project?.metadata.name,
      projectSourceRepos: project?.spec.sourceRepos,
      annotationManifestGeneratePaths: annotationOf({ metadata }, MANIFEST_GENERATE_PATHS_ANNOTATION),
    }),
  };
  const { manifests = [] } = await generateManifests(request, {
    appPath: cli.path(files.path),
    root: cli.path(files.root),
    revision: source.targetRevision ?? '',
    isLocal: true,
    credentials: credentialContext({ store: noCredentials }),
    maxCombinedSize: 0,
    socketDirectory: cli.env['ARGOCD_PLUGINSOCKFILEPATH'] || '/home/argocd/cmp-server/plugins',
    excluded: [],
    logger: cli.log,
    signal: cli.signal,
  });
  return manifests;
}

/** Local files need no passwords. */
const noCredentials: CredentialStore = {
  add: () => '',
  remove: () => {},
  environment: () => ({}),
};

/** Leaves out secrets, because their values on the server are hidden and cannot be compared. */
export const withoutSecrets = (cli: Cli, objects: readonly KubernetesObject[]): KubernetesObject[] =>
  objects.filter((object) => {
    if (!isSecret(gvkOf(object))) return true;
    cli.io.stderr.write(
      `Warning: Secret ${namespaceOf(object)}/${nameOf(object)} is not supported in local diff and will be ignored\n`,
    );
    return false;
  });

async function checkDirectory(cli: Cli, directory: string): Promise<void> {
  try {
    await stat(cli.path(directory));
  } catch (error) {
    throw wrapError(
      `failed to compress files: error creating app tgz file: error inspecting srcPath ${quote(directory)}`,
      pathError('stat', directory, error),
    );
  }
}

/** Sends the files of a directory to the server, which generates the manifests. */
export async function sendLocalFiles(
  cli: Cli,
  client: ApiClient,
  app: AppName,
  directory: string,
  include: readonly string[],
): Promise<KubernetesObject[]> {
  const { packDirectory } = await import('../../../repo/tar.ts');
  const { archivePieces } = await import('../../../repo/stream.ts');
  await checkDirectory(cli, directory);
  let archive: Awaited<ReturnType<typeof packDirectory>>;
  try {
    archive = await packDirectory(cli.path(directory), { include, signal: cli.signal });
  } catch (error) {
    throw wrapError('failed to compress files', error);
  }
  try {
    if (archive.files === 0) throw new ArgoError('INVALID_ARGUMENT', 'no files to send');
    const messages = async function* (): AsyncGenerator<messages.ApplicationManifestQueryWithFilesWrapper> {
      yield { query: { ...app, checksum: archive.checksum } };
      for await (const chunk of archivePieces(archive, 1024)) yield { chunk: { chunk } };
    };
    const service = appService(client);
    const { manifests = [] } = await service.getManifestsWithFiles(messages(), { signal: cli.signal });
    return objectsOf(manifests);
  } finally {
    await archive.close();
  }
}
