/** `argocd cert`: how Argo CD recognises the servers of repositories. */
import { createHash } from 'node:crypto';
import type { RepositoryCertificate } from '../../api/types.ts';
import { ArgoError } from '../../errors.ts';
import {
  decodeCertificate,
  parseSshKnownHosts,
  parseTlsCertificates,
  splitKnownHostsEntry,
} from '../../git/certs.ts';
import { compareStrings } from '../../json/index.ts';
import { subjectOf } from '../../settings/x509-name.ts';
import { onlyArgument } from '../arguments.ts';
import type { Cli } from '../cli.ts';
import type { ApiClient } from '../client.ts';
import { Exit } from '../exit.ts';
import { clientKubeFlags } from '../kube-flags.ts';
import { printResources, typedJson, unknownFormat } from '../output.ts';
import { command, group } from '../parser/command.ts';
import { bool, text } from '../parser/flags.ts';
import { readInput } from '../remote-file.ts';

const certificateService = (client: ApiClient) => client.service('certificate.CertificateService');

const addTlsCommand = command({
  use: 'add-tls SERVERNAME',
  short: 'Add TLS certificate data for connecting to repository server SERVERNAME',
  flags: {
    from: text({ usage: 'Read TLS certificate data from file (default is to read from stdin)' }),
    upsert: bool({ usage: 'Replace existing TLS certificate if certificate is different in input' }),
  },
  run: async (cli, args, { from, upsert }) => {
    const service = certificateService(await cli.connect());
    const serverName = onlyArgument(cli, args);
    if (from === '') cli.printLine('Enter TLS certificate data in PEM format. Press CTRL-D when finished.');
    else cli.printLine(`Reading TLS certificate data in PEM format from '${from}'`);
    const text = from === '' ? await readInput(cli) : await cli.readFile(from);
    const certificates = withoutDuplicates(cli, parseTlsCertificates(text));
    if (certificates.length === 0) {
      cli.printLine('No valid certificates have been detected in the stream.');
      return;
    }
    const certData = Buffer.from(certificates.join('\n')).toString('base64');
    const items = [{ serverName, certType: 'https', certSubType: '', certData, certInfo: '' }];
    await service.createCertificate({ certificates: { items }, upsert }, { signal: cli.signal });
    cli.printLine(
      `Created/updated TLS certificate entry for repository server ${serverName} with ${certificates.length} unique PEM certificates`,
    );
  },
});

function withoutDuplicates(cli: Cli, certificates: readonly string[]): string[] {
  const known = new Set<string>();
  return certificates.filter((pem) => {
    const certificate = decodeCertificate(pem);
    const fingerprint = createHash('sha256').update(certificate.raw).digest('hex');
    if (known.has(fingerprint)) {
      cli.printLine(
        `WARNING: Duplicate certificate detected (SHA256 fingerprint ${fingerprint}, subject '${subjectOf(certificate)}'), skipping.`,
      );
      return false;
    }
    known.add(fingerprint);
    return true;
  });
}

const addSshCommand = command({
  use: 'add-ssh --batch',
  short: 'Add SSH known host entries for repository servers',
  flags: {
    batch: bool({ usage: 'Perform batch processing by reading in SSH known hosts data (mandatory flag)' }),
    from: text({ usage: 'Read SSH known hosts data from file (default is to read from stdin)' }),
    upsert: bool({ usage: 'Replace existing SSH server public host keys if key is different in input' }),
  },
  run: async (cli, _args, { from, batch, upsert }) => {
    const service = certificateService(await cli.connect());
    if (!batch)
      throw new ArgoError(
        'INVALID_ARGUMENT',
        'you need to specify --batch or specify --help for usage instructions',
      );
    if (from === '')
      cli.printLine('Enter SSH known hosts entries, one per line. Press CTRL-D when finished.');
    else cli.printLine(`Reading SSH known hosts entries from file '${from}'`);
    const entries = parseSshKnownHosts(from === '' ? await readInput(cli) : await cli.readFile(from));
    if (entries.length === 0) throw new ArgoError('INVALID_ARGUMENT', 'No valid SSH known hosts data found.');
    const items = entries.flatMap(knownHosts);
    const { items: added } = await service.createCertificate(
      { certificates: { items }, upsert },
      { signal: cli.signal },
    );
    cli.printLine(`Successfully created ${added?.length ?? 0} SSH known host entries`);
  },
});

/** One certificate for each host that a line names. */
function knownHosts(line: string): RepositoryCertificate[] {
  const { host, subType: certSubType, data } = splitKnownHostsEntry(line);
  const certData = Buffer.from(data).toString('base64');
  return host
    .split(',')
    .map((serverName) => ({ serverName, certType: 'ssh', certSubType, certData, certInfo: '' }));
}

const removeCommand = command({
  use: 'rm REPOSERVER',
  short: 'Remove certificate of TYPE for REPOSERVER',
  flags: {
    'cert-sub-type': text({ usage: 'Only remove certs of given sub-type (only for ssh)' }),
    'cert-type': text({ usage: 'Only remove certs of given type (ssh, https)' }),
  },
  run: async (cli, args, flags) => {
    const [hostNamePattern] = args;
    if (hostNamePattern === undefined) return cli.exitWithHelp();
    const service = certificateService(await cli.connect());
    if (hostNamePattern === '*')
      throw new ArgoError('INVALID_ARGUMENT', 'A single wildcard is not allowed as REPOSERVER name.');
    const question = `Are you sure you want to remove all certificates for '${hostNamePattern}'? [y/n]`;
    if (!(await cli.confirm(question))) {
      cli.printLine(`The command to remove all certificates for '${hostNamePattern}' was cancelled.`);
      return;
    }
    const query = {
      hostNamePattern,
      certType: flags['cert-type'],
      certSubType: flags['cert-sub-type'],
    };
    const { items } = await service.deleteCertificate(query, { signal: cli.signal });
    for (const { serverName, certType, certSubType } of items ?? [])
      cli.printLine(`Removed cert for '${serverName}' of type '${certType}' (subtype '${certSubType}')`);
    if (!items?.length) cli.printLine('No certificates were removed (none matched the given pattern)');
  },
});

const listCommand = command({
  use: 'list',
  short: 'List configured certificates',
  flags: {
    'cert-type': text({ usage: "Only list certificates of given type, valid: 'ssh','https'" }),
    'hostname-pattern': text({ usage: 'Only list certificates for hosts matching given glob-pattern' }),
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide', default: 'wide' }),
    sort: text({ usage: 'Set display sort order for output format wide. One of: hostname|type' }),
  },
  run: async (cli, _args, flags) => {
    const { output, 'cert-type': certType, 'hostname-pattern': hostNamePattern } = flags;
    if (!['', 'ssh', 'https'].includes(certType)) {
      cli.printLine('cert-type must be either ssh or https');
      throw new Exit(1);
    }
    const service = certificateService(await cli.connect());
    const query = { hostNamePattern, certType };
    const { items } = await service.listCertificates(query, { signal: cli.signal });
    const certificates = items ?? [];
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        certificates.map((certificate) => typedJson('v1alpha1.RepositoryCertificate', certificate)),
        output,
      );
    else if (output === 'wide' || output === '') printCertificates(cli, certificates, flags.sort);
    else throw unknownFormat(output);
  },
});

function printCertificates(cli: Cli, items: readonly RepositoryCertificate[], order: string): void {
  const keys = { '': 'serverName', hostname: 'serverName', type: 'certType' } as const;
  const key = order === '' || order === 'hostname' || order === 'type' ? keys[order] : undefined;
  const sorted = key === undefined ? items : items.toSorted((a, b) => compareStrings(a[key], b[key]));
  cli.printTable([
    'HOSTNAME\tTYPE\tSUBTYPE\tINFO',
    ...sorted.map(({ serverName, certType, certSubType, certInfo }) =>
      [serverName, certType, certSubType, certInfo].join('\t'),
    ),
  ]);
}

/** `argocd cert` */
export const certCommand = group({
  use: 'cert',
  short: 'Manage repository certificates and SSH known hosts entries',
  example: `  # Add a TLS certificate for cd.example.com to ArgoCD cert store from a file
  argocd cert add-tls --from ~/mycert.pem cd.example.com

  # Add a TLS certificate for cd.example.com to ArgoCD via stdin
  cat ~/mycert.pem | argocd cert add-tls cd.example.com

  # Add SSH known host entries for cd.example.com to ArgoCD by scanning host
  ssh-keyscan cd.example.com | argocd cert add-ssh --batch

  # List all known TLS certificates
  argocd cert list --cert-type https

  # Remove all TLS certificates for cd.example.com
  argocd cert rm --cert-type https cd.example.com

  # Remove all certificates and SSH known host entries for cd.example.com
  argocd cert rm cd.example.com
`,
  flags: {
    ...clientKubeFlags,
  },
  commands: [addTlsCommand, addSshCommand, listCommand, removeCommand],
});
