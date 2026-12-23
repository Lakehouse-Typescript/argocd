/** `argocd repocreds`: credentials for all repositories below a URL. */
import type { RepoCreds } from '../../api/types.ts';
import { onlyArgument } from '../arguments.ts';
import type { ApiClient } from '../client.ts';
import { clientKubeFlags } from '../kube-flags.ts';
import { printResources, typedJson, unknownFormat } from '../output.ts';
import { command, group } from '../parser/command.ts';
import { bool, int64, text } from '../parser/flags.ts';
import {
  askPassword,
  checkPlainHttp,
  checkTokenAlone,
  checkTokenType,
  checkTokenUrl,
  clientCertificate,
  cloudKeys,
  sshKey,
} from '../repository-options.ts';

const credsService = (client: ApiClient) => client.service('repocreds.RepoCredsService');

const addCommand = command({
  use: 'add REPOURL',
  short: 'Add git repository connection parameters',
  example: `  # Add credentials with user/pass authentication to use for all repositories under https://git.example.com/repos
  argocd repocreds add https://git.example.com/repos/ --username git --password secret

  # Add credentials with bearer token authentication to use for all BitBucket Data Center repositories under https://bitbucket.example.com/scm
  argocd repocreds add https://bitbucket.example.com/scm/ --bearer-token secret-token

  # Add credentials with SSH private key authentication to use for all repositories under ssh://git@git.example.com/repos
  argocd repocreds add ssh://git@git.example.com/repos/ --ssh-private-key-path ~/.ssh/id_rsa

  # Add credentials with GitHub App authentication to use for all repositories under https://github.com/repos. github-app-installation-id is optional, if not provided, the installation id will be fetched from the GitHub API.
  argocd repocreds add https://github.com/repos/ --github-app-id 1 --github-app-installation-id 2 --github-app-private-key-path test.private-key.pem

  # Add credentials with GitHub App authentication to use for all repositories under https://ghe.example.com/repos. github-app-installation-id is optional, if not provided, the installation id will be fetched from the GitHub API.
  argocd repocreds add https://ghe.example.com/repos/ --github-app-id 1 --github-app-installation-id 2 --github-app-private-key-path test.private-key.pem --github-app-enterprise-base-url https://ghe.example.com/api/v3

  # Add credentials with helm oci registry so that these oci registry urls do not need to be added as repos individually.
  argocd repocreds add localhost:5000/myrepo --enable-oci --type helm 

  # Add credentials with GCP credentials for all repositories under https://source.developers.google.com/p/my-google-cloud-project/r/
  argocd repocreds add https://source.developers.google.com/p/my-google-cloud-project/r/ --gcp-service-account-key-path service-account-key.json

  # Add credentials with Azure Service Principal to use for all repositories under https://dev.azure.com/my-devops-organization
  argocd repocreds add https://dev.azure.com/my-devops-organization --azure-service-principal-client-id 12345678-1234-1234-1234-123456789012 --azure-service-principal-client-secret test --azure-service-principal-tenant-id 12345678-1234-1234-1234-123456789012

  # Add credentials with Azure Service Principal to use for all repositories under https://dev.azure.com/my-devops-organization when not using default Azure public cloud
  argocd repocreds add https://dev.azure.com/my-devops-organization --azure-service-principal-client-id 12345678-1234-1234-1234-123456789012 --azure-service-principal-client-secret test --azure-service-principal-tenant-id 12345678-1234-1234-1234-123456789012 --azure-active-directory-endpoint https://login.microsoftonline.de
`,
  flags: {
    'azure-active-directory-endpoint': text({
      usage:
        'Active Directory endpoint when not using default Azure public cloud (e.g. https://login.microsoftonline.de)',
    }),
    'azure-service-principal-client-id': text({ usage: 'client id of the Azure Service Principal' }),
    'azure-service-principal-client-secret': text({ usage: 'client secret of the Azure Service Principal' }),
    'azure-service-principal-tenant-id': text({ usage: 'tenant id of the Azure Service Principal' }),
    'bearer-token': text({ usage: 'bearer token to the Git repository' }),
    'enable-oci': bool({ usage: 'Specifies whether helm-oci support should be enabled for this repo' }),
    'force-http-basic-auth': bool({ usage: 'whether to force basic auth when connecting via HTTP' }),
    'gcp-service-account-key-path': text({ usage: 'service account key for the Google Cloud Platform' }),
    'github-app-enterprise-base-url': text({
      usage: 'base url to use when using GitHub Enterprise (e.g. https://ghe.example.com/api/v3',
    }),
    'github-app-id': int64({ usage: 'id of the GitHub Application' }),
    'github-app-installation-id': int64({
      usage: 'installation id of the GitHub Application (optional, will be auto-discovered if not provided)',
    }),
    'github-app-private-key-path': text({ usage: 'private key of the GitHub Application' }),
    'insecure-oci-force-http': bool({ usage: 'Use http when accessing an OCI repository' }),
    password: text({ usage: 'password to the repository' }),
    'proxy-url': text({ usage: 'If provided, this URL will be used to connect via proxy' }),
    'ssh-private-key-path': text({ usage: 'path to the private ssh key (e.g. ~/.ssh/id_rsa)' }),
    'tls-client-cert-key-path': text({ usage: "path to the TLS client cert's key (must be PEM format)" }),
    'tls-client-cert-path': text({ usage: 'path to the TLS client cert (must be PEM format)' }),
    type: text({ usage: 'type of the repository, "git" or "helm"', default: 'git' }),
    upsert: bool({ usage: 'Override an existing repository with the same name even if the spec differs' }),
    'use-azure-workload-identity': bool({
      usage: 'whether to use azure workload identity for authentication',
    }),
    username: text({ usage: 'username to the repository' }),
  },
  run: async (cli, args, flags) => {
    const url = onlyArgument(cli, args);
    const creds: RepoCreds = {
      url,
      type: flags.type,
      username: flags.username,
      password: flags.password,
      bearerToken: flags['bearer-token'],
      ...(await sshKey(cli, url, flags['ssh-private-key-path'])),
      ...(await clientCertificate(cli, url, flags)),
      ...(await cloudKeys(cli, url, flags)),
      githubAppID: Number(flags['github-app-id']),
      githubAppInstallationID: Number(flags['github-app-installation-id']),
      githubAppEnterpriseBaseUrl: flags['github-app-enterprise-base-url'],
      enableOCI: flags['enable-oci'],
      insecureOCIForceHttp: flags['insecure-oci-force-http'],
      forceHttpBasicAuth: flags['force-http-basic-auth'],
      useAzureWorkloadIdentity: flags['use-azure-workload-identity'],
      proxy: flags['proxy-url'],
      azureServicePrincipalClientId: flags['azure-service-principal-client-id'],
      azureServicePrincipalClientSecret: flags['azure-service-principal-client-secret'],
      azureServicePrincipalTenantId: flags['azure-service-principal-tenant-id'],
      azureActiveDirectoryEndpoint: flags['azure-active-directory-endpoint'],
    };
    const service = credsService(await cli.connect());
    await askPassword(cli, creds);
    checkTokenAlone(creds);
    checkTokenType(creds);
    checkTokenUrl(creds, url);
    checkPlainHttp(creds);
    const request = { creds, upsert: flags.upsert };
    const added = await service.createRepositoryCredentials(request, { signal: cli.signal });
    cli.printLine(`Repository credentials for '${added.url}' added`);
  },
});

const listCommand = command({
  use: 'list',
  short: 'List configured repository credentials',
  example: `  # List all repo urls
  argocd repocreds list
  
  # List all repo urls in json format
  argocd repocreds list -o json
  
  # List all repo urls in yaml format
  argocd repocreds list -o yaml
  
  # List all repo urls in url format
  argocd repocreds list -o url`,
  flags: {
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml|wide|url', default: 'wide' }),
  },
  run: async (cli, _args, { output }) => {
    const service = credsService(await cli.connect());
    const { items } = await service.listRepositoryCredentials({}, { signal: cli.signal });
    const all = items ?? [];
    if (output === 'json' || output === 'yaml')
      printResources(
        cli,
        all.map((creds) => typedJson('v1alpha1.RepoCreds', creds)),
        output,
      );
    else if (output === 'url') for (const { url } of all) cli.printLine(url);
    else if (output === 'wide' || output === '')
      cli.printTable(['URL PATTERN\tUSERNAME\tSSH_CREDS\tTLS_CREDS', ...all.map(credentialsRow)]);
    else throw unknownFormat(output);
  },
});

const credentialsRow = ({ url, username, sshPrivateKey, tlsClientCertData }: RepoCreds): string =>
  [url, username || '-', Boolean(sshPrivateKey), Boolean(tlsClientCertData)].join('\t');

const removeCommand = command({
  use: 'rm CREDSURL',
  short: 'Remove repository credentials',
  example: `  # Remove credentials for the repositories with URL https://git.example.com/repos
  argocd repocreds rm https://git.example.com/repos/`,
  flags: {},
  run: async (cli, args) => {
    if (args.length === 0) cli.exitWithHelp();
    const service = credsService(await cli.connect());
    for (const url of args)
      if (await cli.confirm(`Are you sure you want to remove '${url}'? [y/n] `)) {
        await service.deleteRepositoryCredentials({ url }, { signal: cli.signal });
        cli.printLine(`Repository credentials for '${url}' removed`);
      } else cli.printLine(`The command to remove '${url}' was cancelled.`);
  },
});

/** `argocd repocreds` */
export const repoCredsCommand = group({
  use: 'repocreds',
  short: 'Manage credential templates for repositories',
  example: `  # Add credentials with user/pass authentication to use for all repositories under the specified URL
  argocd repocreds add URL --username USERNAME --password PASSWORD
  
  # List all the configured repository credentials
  argocd repocreds list
  
  # Remove credentials for the repositories with specified URL
  argocd repocreds rm URL`,
  flags: {
    ...clientKubeFlags,
  },
  commands: [addCommand, listCommand, removeCommand],
});
