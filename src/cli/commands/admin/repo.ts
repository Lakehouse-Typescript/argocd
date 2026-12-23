/** `argocd admin repo generate-spec`: a repository as a secret for a repository with manifests. */
import type { Repository } from '../../../api/types.ts';
import { ArgoError } from '../../../errors.ts';
import { repositorySecretName, repositoryToSecret } from '../../../settings/index.ts';
import { withSecretType } from '../../../settings/secret-names.ts';
import { newObject } from '../../../settings/settings-store.ts';
import { onlyArgument } from '../../arguments.ts';
import { printManifests, readableSecret } from '../../output.ts';
import { command } from '../../parser/command.ts';
import { text } from '../../parser/flags.ts';
import {
  askPassword,
  checkTokenAlone,
  checkTokenType,
  checkTokenUrl,
  clientCertificate,
  repoFlags,
  repositoryOf,
  sshKey,
} from '../../repository-options.ts';
import { helpGroup } from './common.ts';

const generateCommand = command({
  use: 'generate-spec REPOURL',
  short: 'Generate declarative config for a repo',
  example: `  
  # Add a Git repository via SSH using a private key for authentication, ignoring the server's host key:
  argocd admin repo generate-spec git@git.example.com:repos/repo --insecure-ignore-host-key --ssh-private-key-path ~/id_rsa

  # Add a Git repository via SSH on a non-default port - need to use ssh:// style URLs here
  argocd admin repo generate-spec ssh://git@git.example.com:2222/repos/repo --ssh-private-key-path ~/id_rsa

  # Add a private Git repository via HTTPS using username/password and TLS client certificates:
  argocd admin repo generate-spec https://git.example.com/repos/repo --username git --password secret --tls-client-cert-path ~/mycert.crt --tls-client-cert-key-path ~/mycert.key

  # Add a private Git BitBucket Data Center repository via HTTPS using bearer token:
  argocd admin repo generate-spec https://bitbucket.example.com/scm/proj/repo --bearer-token secret-token

  # Add a private Git repository via HTTPS using username/password without verifying the server's TLS certificate
  argocd admin repo generate-spec https://git.example.com/repos/repo --username git --password secret --insecure-skip-server-verification

  # Add a public Helm repository named 'stable' via HTTPS
  argocd admin repo generate-spec https://charts.helm.sh/stable --type helm --name stable  

  # Add a private Helm repository named 'stable' via HTTPS
  argocd admin repo generate-spec https://charts.helm.sh/stable --type helm --name stable --username test --password test

  # Add a private Helm OCI-based repository named 'stable' via HTTPS
  argocd admin repo generate-spec helm-oci-registry.cn-zhangjiakou.cr.aliyuncs.com --type helm --name stable --enable-oci --username test --password test

  # Add a private HTTPS OCI repository named 'stable'
  argocd admin repo generate-spec oci://helm-oci-registry.cn-zhangjiakou.cr.aliyuncs.com --type oci --name stable --username test --password test
  
  # Add a private OCI repository named 'stable' without verifying the server's TLS certificate
  argocd admin repo generate-spec oci://helm-oci-registry.cn-zhangjiakou.cr.aliyuncs.com --type oci --name stable --username test --password test --insecure-skip-server-verification
  
  # Add a private HTTP OCI repository named 'stable'
  argocd admin repo generate-spec oci://helm-oci-registry.cn-zhangjiakou.cr.aliyuncs.com --type oci --name stable --username test --password test --insecure-oci-force-http

  # Add a private Git repository on GitHub.com via GitHub App. github-app-installation-id is optional, if not provided, the installation id will be fetched from the GitHub API.
  argocd admin repo generate-spec https://git.example.com/repos/repo --github-app-id 1 --github-app-installation-id 2 --github-app-private-key-path test.private-key.pem

  # Add a private Git repository on GitHub Enterprise via GitHub App. github-app-installation-id is optional, if not provided, the installation id will be fetched from the GitHub API.
  argocd admin repo generate-spec https://ghe.example.com/repos/repo --github-app-id 1 --github-app-installation-id 2 --github-app-private-key-path test.private-key.pem --github-app-enterprise-base-url https://ghe.example.com/api/v3

  # Add a private Git repository on Google Cloud Sources via GCP service account credentials
  argocd admin repo generate-spec https://source.developers.google.com/p/my-google-cloud-project/r/my-repo --gcp-service-account-key-path service-account-key.json
`,
  flags: {
    ...repoFlags,
    output: text({ short: 'o', usage: 'Output format. One of: json|yaml', default: 'yaml' }),
  },
  run: async (cli, args, flags) => {
    const url = onlyArgument(cli, args);
    const { 'ssh-private-key-path': keyPath, output } = flags;
    const refusal = '--ssh-private-key-path is only supported for SSH repositories';
    const repository: Repository = {
      ...repositoryOf(url, flags),
      ...(await sshKey(cli, url, keyPath, refusal)),
      ...(await clientCertificate(cli, url, flags)),
    };
    if (repository.type === 'helm' && !repository.name)
      throw new ArgoError('INVALID_ARGUMENT', "must specify --name for repos of type 'helm'");
    await askPassword(cli, repository);
    checkTokenAlone(repository);
    checkTokenUrl(repository, url);
    checkTokenType(repository);
    const empty = newObject('Secret', repositorySecretName('repo', url, repository.project));
    const secret = withSecretType(repositoryToSecret(repository, empty), 'repository');
    printManifests(cli, [readableSecret(secret)], output);
  },
});

/** `argocd admin repo` */
export const repoCommand = helpGroup({
  use: 'repo',
  short: 'Manage repositories configuration',
  flags: {},
  commands: [generateCommand],
});
