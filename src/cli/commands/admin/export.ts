/** `argocd admin export`: everything that users have stored in Argo CD, as one YAML file. */

import { hasReason } from '../../../cluster/api-error.ts';
import { errorMessage } from '../../../errors.ts';
import { withoutEmpty } from '../../../json/index.ts';
import type { KubernetesObject, ObjectMeta } from '../../../kube/types.ts';
import { isNamespaceEnabled } from '../../../project/namespaces.ts';
import { APPLICATION_SETS, APPLICATIONS, PROJECTS } from '../../../server/resource-types.ts';
import { stringifyYaml } from '../../../yaml/index.ts';
import type { Cli } from '../../cli.ts';
import { openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { command } from '../../parser/command.ts';
import { bool, text, textList } from '../../parser/flags.ts';
import { chosenNamespaces, isArgoCdSecret, MAIN_CONFIG_MAPS } from './backup.ts';
import { CONFIG_MAPS, listObjects, SECRETS, writeResult } from './common.ts';

/** `argocd admin export` */
export const exportCommand = command({
  use: 'export',
  short: 'Export all Argo CD data to stdout (default) or a file',
  persistentFlags: kubeFlags,
  flags: {
    'application-namespaces': textList({
      usage:
        "Comma-separated list of namespace globs to export applications from, in addition to the control plane namespace (Argo CD namespace). By default, all applications from the control plane namespace are always exported. If this flag is provided, applications from the specified namespaces are exported along with the control plane namespace. If not specified, the value from 'application.namespaces' in argocd-cmd-params-cm is used (if defined in the ConfigMap). If the ConfigMap value is not set, only applications from the control plane namespace are exported.",
    }),
    'applicationset-namespaces': textList({
      usage:
        "Comma-separated list of namespace globs to export ApplicationSets from, in addition to the control plane namespace (Argo CD namespace). By default, all ApplicationSets from the control plane namespace are always exported. If this flag is provided, ApplicationSets from the specified namespaces are exported along with the control plane namespace. If not specified, the value from 'applicationsetcontroller.namespaces' in argocd-cmd-params-cm is used (if defined in the ConfigMap). If the ConfigMap value is not set, only ApplicationSets from the control plane namespace are exported.",
    }),
    out: text({ short: 'o', usage: 'Output to the specified file instead of stdout', default: '-' }),
    'strip-status': bool({
      usage: 'Strip status field from exported resources for a clean, re-creatable manifest set',
    }),
  },
  run: async (cli, _args, flags) => {
    const access = openKube(cli);
    const { client, namespace } = access;
    const { signal } = cli;
    const { apps, sets } = await chosenNamespaces(cli, access, flags);
    const list = (type: typeof APPLICATIONS, isEverywhere = false) =>
      listObjects(client, type, { signal, ...(!isEverywhere && { namespace }) });

    const objects: KubernetesObject[] = [];
    for (const name of MAIN_CONFIG_MAPS)
      objects.push(await client.get(CONFIG_MAPS, name, { namespace, signal }));
    objects.push(...(await list(SECRETS)).filter(isArgoCdSecret));
    objects.push(...(await list(PROJECTS)));
    const isWanted = (enabled: readonly string[]) => (object: KubernetesObject) =>
      isNamespaceEnabled(object.metadata?.namespace ?? '', namespace, enabled);
    objects.push(...(await list(APPLICATIONS, apps.length > 0)).filter(isWanted(apps)));
    const applicationSets = await list(APPLICATION_SETS, sets.length > 0).catch((error) =>
      ignoreMissing(cli, error),
    );
    objects.push(...applicationSets.filter(isWanted(sets)));

    const documents = objects.map((object) => {
      const { status, ...rest } = exported(object, namespace);
      const isKept = status !== undefined && !flags['strip-status'];
      return `${stringifyYaml(isKept ? { ...rest, status } : rest)}---\n`;
    });
    await writeResult(cli, flags.out, documents.join(''));
  },
});

/** A user without the right to read application sets, or a cluster without them, still gets everything else. */
function ignoreMissing(cli: Cli, error: unknown): KubernetesObject[] {
  if (hasReason(error, 'Forbidden')) cli.log.warn(errorMessage(error));
  else if (!hasReason(error, 'NotFound')) throw error;
  return [];
}

/** Leaves out what belongs to one cluster. The namespace is only there when it is not that of Argo CD. */
function exported(object: KubernetesObject, argoCdNamespace: string): KubernetesObject {
  const { name, namespace, finalizers, labels, annotations } = object.metadata ?? {};
  const isOther = namespace !== undefined && namespace !== argoCdNamespace;
  return {
    ...object,
    metadata: withoutEmpty<ObjectMeta>({
      name,
      finalizers,
      labels,
      annotations,
      namespace: isOther ? namespace : undefined,
    }),
  };
}
