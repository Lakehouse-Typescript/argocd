/** `argocd repo`: repositories and how to reach them. */
import type { Repository } from '../../api/types.ts';
import { ArgoError } from '../../errors.ts';
import type { messages } from '../../rpc/index.ts';
import { hasCredentials } from '../../settings/index.ts';
import { onlyArgument } from '../arguments.ts';
import type { Cli } from '../cli.ts';
import type { ApiClient } from '../client.ts';
import { clientKubeFlags } from '../kube-flags.ts';
import { printResource, printResources, typedJson } from '../output.ts';
import { command, group } from '../parser/command.ts';
import { bool, text } from '../parser/flags.ts';
import {
  askPassword,
  checkPlainHttp,
  checkTokenAlone,
  checkTokenType,
  checkTokenUrl,
  clientCertificate,
  cloudKeys,
  repoFlags,
  repositoryOf,
  sshKey,
} from '../repository-options.ts';

const repoService = (client: ApiClient) => client.service('repository.RepositoryService');

/** What the server needs to try to reach a repository. */
function accessQuery(repository: Repository): messages.RepoAccessQuery {
  const {
    insecureIgnoreHostKey = false,
    insecure = false,
    enableOCI = false,
    insecureOCIForceHttp = false,
    ...rest
  } = repository;
  return {
    ...rest,
    insecure: insecureIgnoreHostKey || insecure,
    enableOci: enableOCI,
    insecureOciForceHttp: insecureOCIForceHttp,
  };
}

const addCommand = command({
  use: 'add REPOURL',
  short: 'Add git, oci or helm repository connection parameters',
  example: `  # Add a Git repository via SSH using a private key for authentication, ignoring the server's host key:
  argocd repo add git@git.example.com:repos/repo --insecure-ignore-host-key --ssh-private-key-path ~/id_rsa

  # Add a Git repository via SSH on a non-default port - need to use ssh:// style URLs here
  argocd repo add ssh://git@git.example.com:2222/repos/repo --ssh-private-key-path ~/id_rsa

  # Add a Git repository via SSH using socks5 proxy with no proxy credentials
  argocd repo add ssh://git@github.com/argoproj/argocd-example-apps --ssh-private-key-path ~/id_rsa --proxy socks5://your.proxy.server.ip:1080

  # Add a Git repository via SSH using socks5 proxy with proxy credentials
  argocd repo add ssh://git@github.com/argoproj/argocd-example-apps --ssh-private-key-path ~/id_rsa --proxy socks5://username:password@your.proxy.server.ip:1080

  # Add a private Git repository via HTTPS using username/password and TLS client certificates:
  argocd repo add https://git.example.com/repos/repo --username git --password secret --tls-client-cert-path ~/mycert.crt --tls-client-cert-key-path ~/mycert.key

  # Add a private Git repository via HTTPS using username/password without verifying the server's TLS certificate
  argocd repo add https://git.example.com/repos/repo --username git --password secret --insecure-skip-server-verification

  # Add a public Helm repository named 'stable' via HTTPS
  argocd repo add https://charts.helm.sh/stable --type helm --name stable  

  # Add a private Helm repository named 'stable' via HTTPS
  argocd repo add https://charts.helm.sh/stable --type helm --name stable --username test --password test

  # Add a private Helm OCI-based repository named 'stable' via HTTPS
  argocd repo add helm-oci-registry.cn-zhangjiakou.cr.aliyuncs.com --type helm --name stable --enable-oci --username test --password test
  
  # Add a private HTTPS OCI repository named 'stable'
  argocd repo add oci://helm-oci-registry.cn-zhangjiakou.cr.aliyuncs.com --type oci --name stable --username test --password test
  
  # Add a private OCI repository named 'stable' without verifying the server's TLS certificate
  argocd repo add oci://helm-oci-registry.cn-zhangjiakou.cr.aliyuncs.com --type oci --name stable --username test --password test --insecure-skip-server-verification
  
  # Add a private HTTP OCI repository named 'stable'
  argocd repo add oci://helm-oci-registry.cn-zhangjiakou.cr.aliyuncs.com --type oci --name stable --username test --password test --insecure-oci-force-http

  # Add a private Git repository on GitHub.com via GitHub App. github-app-installation-id is optional, if not provided, the installation id will be fetched from the GitHub API.
  argocd repo add https://git.example.com/repos/repo --github-app-id 1 --github-app-installation-id 2 --github-app-private-key-path test.private-key.pem

  # Add a private Git repository on GitHub Enterprise via GitHub App. github-app-installation-id is optional, if not provided, the installation id will be fetched from the GitHub API.
  argocd repo add https://ghe.example.com/repos/repo --github-app-id 1 --github-app-installation-id 2 --github-app-private-key-path test.private-key.pem --github-app-enterprise-base-url https://ghe.example.com/api/v3

  # Add a private Git repository on Google Cloud Sources via GCP service account credentials
  argocd repo add https://source.developers.google.com/p/my-google-cloud-project/r/my-repo --gcp-service-account-key-path service-account-key.json

  # Add a private Git repository on Azure Devops via Azure Service Principal credentials
  argocd repo add https://dev.azure.com/my-devops-organization/my-devops-project/_git/my-devops-repo --azure-service-principal-client-id 12345678-1234-1234-1234-123456789012 --azure-service-principal-client-secret test --azure-service-principal-tenant-id 12345678-1234-1234-1234-123456789012

  # Add a private Git repository on Azure Devops via Azure Service Principal credentials when not using default Azure public cloud
  argocd repo add https://dev.azure.com/my-devops-organization/my-devops-project/_git/my-devops-repo --azure-service-principal-client-id 12345678-1234-1234-1234-123456789012 --azure-service-principal-client-secret test --azure-service-principal-tenant-id 12345678-1234-1234-1234-123456789012 --azure-active-directory-endpoint https://login.microsoftonline.de
`,
  flags: {
    ...repoFlags,
    upsert: bool({ usage: 'Override an existing repository with the same name even if the spec differs' }),
  },
  run: async (cli, args, flags) => {
    const url = onlyArgument(cli, args);
    const repository: Repository = {
      ...repositoryOf(url, flags),
      ...(await sshKey(cli, url, flags['ssh-private-key-path'])),
      ...(await clientCertificate(cli, url, flags)),
      ...(await cloudKeys(cli, url, flags)),
    };
    if (repository.type === 'helm' && !repository.name)
      throw new ArgoError('INVALID_ARGUMENT', "Must specify --name for repos of type 'helm'");
    checkPlainHttp(repository);
    const service = repoService(await cli.connect());
    await askPassword(cli, repository);
    checkTokenAlone(repository);
    checkTokenType(repository);
    checkTokenUrl(repository, url);
    await service.validateAccess(accessQuery(repository), { signal: cli.signal });
    const request = { repo: repository, upsert: flags.upsert };
    const added = await service.createRepository(request, { signal: cli.signal });
    cli.printLine(`Repository '${added.repo}' added`);
  },
});

const getCommand = command({
  use: 'get REPO',
  short: 'Get a configured repository by URL',
  example: `
  # Get Git or Helm repository details in wide format (default, '-o wide')
  argocd repo get https://git.example.com/repos/repo

  # Get repository details in YAML format
  argocd repo get https://git.example.com/repos/repo -o yaml

  # Get repository details in JSON format
  argocd repo get https://git.example.com/repos/repo -o json

  # Get repository URL
  argocd repo get https://git.example.com/repos/repo -o url
`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|url', default: 'wide' }),
    project: text({ usage: 'project of the repository' }),
    refresh: text({ usage: 'Force a cache refresh on connection status. Supported values: hard' }),
  },
  run: async (cli, args, { project, output, refresh }) => {
    const repo = onlyArgument(cli, args);
    const service = repoService(await cli.connect());
    const query = { repo, forceRefresh: isHardRefresh(refresh), appProject: project };
    const repository = await service.get(query, { signal: cli.signal });
    if (output === 'json' || output === 'yaml')
      printResource(cli, typedJson('v1alpha1.Repository', repository), output);
    else printRepositories(cli, [repository], output);
  },
});

const listCommand = command({
  use: 'list',
  short: 'List configured repositories',
  example: `
  # List all repositories
  argocd repo list

  # List repositories in wide format
  argocd repo list -o wide

  # List repositories in YAML format
  argocd repo list -o yaml

  # List repositories in JSON format
  argocd repo list -o json

  # List urls of repositories
  argocd repo list -o url

  # Force refresh of cached repository connection status
  argocd repo list --refresh hard
`,
  flags: {
    output: text({
      short: 'o',
      usage: 'Output format. Supported formats: yaml|json|url|wide',
      default: 'wide',
    }),
    refresh: text({ usage: 'Force a cache refresh on connection status. Supported values: hard' }),
  },
  run: async (cli, _args, { output, refresh }) => {
    const service = repoService(await cli.connect());
    const query = { forceRefresh: isHardRefresh(refresh) };
    const { items = [] } = await service.listRepositories(query, { signal: cli.signal });
    const repositories = items ?? [];
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        repositories.map((repository) => typedJson('v1alpha1.Repository', repository)),
        output,
      );
    else printRepositories(cli, repositories, output);
  },
});

function isHardRefresh(refresh: string): boolean {
  if (refresh !== '' && refresh !== 'hard')
    throw new ArgoError('INVALID_ARGUMENT', `unknown refresh value: ${refresh}. Supported values: hard`);
  return refresh === 'hard';
}

function printRepositories(cli: Cli, repositories: readonly Repository[], output: string): void {
  if (output === 'url') for (const { repo } of repositories) cli.printLine(repo);
  else if (output === 'wide' || output === '')
    cli.printTable([
      'TYPE\tNAME\tREPO\tINSECURE\tOCI\tLFS\tCREDS\tSTATUS\tMESSAGE\tPROJECT',
      ...repositories.map(repositoryRow),
    ]);
  else
    throw new ArgoError(
      'INVALID_ARGUMENT',
      `unknown output format: ${output}. Supported formats: yaml|json|url|wide`,
    );
}

function repositoryRow(repository: Repository): string {
  const { type = '', name = '', repo, enableOCI = false, enableLfs = false, project = '' } = repository;
  const { status = '', message = '' } = repository.connectionState ?? {};
  const isInsecure = Boolean(repository.insecure || repository.insecureIgnoreHostKey);
  const credentials = repository.inheritedCreds ? 'inherited' : hasCredentials(repository);
  return [type, name, repo, isInsecure, enableOCI, enableLfs, credentials, status, message, project].join(
    '\t',
  );
}

const removeCommand = command({
  use: 'rm REPO ...',
  short: 'Remove configured repositories',
  example: `
  # Remove a single repository
  argocd repo rm https://github.com/yourusername/your-repo.git

  # Remove multiple repositories
  argocd repo rm https://github.com/yourusername/your-repo.git https://git.example.com/repo2.git

  # Remove repositories for a specific project
  argocd repo rm https://github.com/yourusername/your-repo.git --project myproject

  # Remove repository using SSH URL
  argocd repo rm git@github.com:yourusername/your-repo.git
`,
  flags: {
    project: text({ usage: 'project of the repository' }),
  },
  run: async (cli, args, { project }) => {
    if (args.length === 0) cli.exitWithHelp();
    const service = repoService(await cli.connect());
    for (const repo of args)
      if (await cli.confirm(`Are you sure you want to delete repository '${repo}'? [y/n]`)) {
        await service.deleteRepository({ repo, appProject: project }, { signal: cli.signal });
        cli.printLine(`Repository '${repo}' removed`);
      } else cli.printLine(`The command to delete '${repo}' was cancelled.`);
  },
});

/** `argocd repo` */
export const repoCommand = group({
  use: 'repo',
  short: 'Manage repository connection parameters',
  example: `
# Add git repository connection parameters
argocd repo add git@git.example.com:repos/repo

# Get a Configured Repository by URL
argocd repo get https://github.com/yourusername/your-repo.git

# List Configured Repositories
argocd repo list

# Remove Configured Repositories
argocd repo rm https://github.com/yourusername/your-repo.git
`,
  flags: {
    ...clientKubeFlags,
  },
  commands: [addCommand, getCommand, listCommand, removeCommand],
});
