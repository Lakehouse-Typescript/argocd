import { Random, SEED } from '../support/conformance.ts';
import { type Case, compareWithOriginal } from './support/compare.ts';
import { type Pool, randomFlags } from './support/generate.ts';
import { notFound } from './support/world.ts';

const RSA_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIDVTCCAj2gAwIBAgIUT/x3pjEybv2nG/8Ej8WWLdKCOFYwDQYJKoZIhvcNAQEL
BQAwOTELMAkGA1UEBhMCREUxEDAOBgNVBAoMB0V4YW1wbGUxGDAWBgNVBAMMD2dp
dC5leGFtcGxlLmNvbTAgFw0yNjEyMjMwNzI3NDZaGA8yMTI2MTEyOTA3Mjc0Nlow
OTELMAkGA1UEBhMCREUxEDAOBgNVBAoMB0V4YW1wbGUxGDAWBgNVBAMMD2dpdC5l
eGFtcGxlLmNvbTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALVw/QvG
3G7Ldh+lL/J8aHePPNCXkJnNwUHMn2DeMEmbMY3JTRzRXyf2fadQBcmfrsW0a0bX
l71AReTvvpa5XFZ4QSTKoKikl6JE5VDOKGw7QWbkc2JIRZTTZshe2xNWQe1zN+0T
Uy4n0PYQPQejUlxX1D09jtxbEOlHnhxf15uNVt4HYxjm3CM/ncuh0/9ef6mMJc55
Z95JEpYotSfcdU+5dGy1CNrEtXvku5+fj4UPL8vMrs7ZbVRW7/bHYeuCZSQ8Ow0D
gWO7Sp6yJB8FbWXdE2OJWUlQGrb+Ko0XFpmOJsP/Z11IYSwnAAlEw7P2xbQhecEQ
xdUwAHlaDn4rwIcCAwEAAaNTMFEwHQYDVR0OBBYEFNNY0N8/SgRYBXyGlYW6RSeg
nGmRMB8GA1UdIwQYMBaAFNNY0N8/SgRYBXyGlYW6RSegnGmRMA8GA1UdEwEB/wQF
MAMBAf8wDQYJKoZIhvcNAQELBQADggEBABb+sht5LGd1ElWO4qwr9orRWhei6Muh
qi6Txz1+zMiqUME1SjT0bIco2NDnRhWahDKHxFnxOJxLyQp1GfEdHAbuNsqe0Vyw
1nu+joMq6c38UmevMtmFaZYrsBUMAgo8YHKppOOILxmWnkKcz7BQy8/h2iXGWLuV
rkPjpIRtmaSxyI7EG+/f50klsJFHZZUC2ssvpHKqP0FCn6QEnjuYzmC5cu9B/7ou
EVCUmmwtrit9aFcdHCn5HHNtRiedeHtlt9ejgIdJ2rh81bHY/yrJ4LSZ/JnV3+Zt
hXRcqkCpc4u7T4WCQ+hii0MKBA8/G6xzPEj7gD3xizJEfmgKy1EOy2A=
-----END CERTIFICATE-----
`;
const EC_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBiTCCAS+gAwIBAgIUfvGwIykDtbQGRJklM5EvIO2hC+EwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOY2EuZXhhbXBsZS5jb20wIBcNMjYxMjIzMDcyNzQ2WhgPMjEy
NjExMjkwNzI3NDZaMBkxFzAVBgNVBAMMDmNhLmV4YW1wbGUuY29tMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEv8qjAU38hnApqFKf2O7w1DV4LvAsbt7M4zVoZvMF
qcRqsfy5Fs2l3Z7BzZ+orDLETI9G8YaYLoUQparHTi6JQKNTMFEwHQYDVR0OBBYE
FHTNI70F9Y3r0ENZjc8v+Dc/mH5ZMB8GA1UdIwQYMBaAFHTNI70F9Y3r0ENZjc8v
+Dc/mH5ZMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIhAPatD/eV
CJs4t1Ldm82IZ7pUwRLcvDl+PGpkn+vd6ziJAiBZ1+NKV6KYxDW3XUH1fqykEsjs
lCSPIpyNjpVy4zIp3Q==
-----END CERTIFICATE-----
`;

const random = new Random(SEED);

const CREATED = '2024-03-01T10:20:30Z';
const sets = [
  {
    metadata: { name: 'clusters', namespace: 'argocd', creationTimestamp: CREATED, labels: { team: 'a' } },
    spec: {
      generators: [{ list: { elements: [{ cluster: 'production' }] } }],
      syncPolicy: { preserveResourcesOnDeletion: true, applicationsSync: 'create-only' },
      template: {
        metadata: { name: '{{cluster}}-web' },
        spec: {
          project: 'web',
          source: {
            repoURL: 'https://charts.example.com',
            chart: 'web',
            targetRevision: '1.2.3',
            helm: { parameters: [{ name: 'image.tag', value: 'v1' }], valueFiles: ['a.yaml'] },
          },
          destination: { server: 'https://production.example.com', namespace: 'web' },
          syncPolicy: { automated: { prune: true } },
        },
      },
    },
    status: {
      health: { status: 'Healthy' },
      conditions: [
        {
          type: 'ErrorOccurred',
          message: 'all fine',
          lastTransitionTime: CREATED,
          status: 'False',
          reason: 'Up',
        },
        {
          type: 'ResourcesUpToDate',
          message: 'done',
          lastTransitionTime: CREATED,
          status: 'True',
          reason: 'Up',
        },
        { type: 'ParametersGenerated', message: 'yes', status: 'True', reason: 'Up' },
      ],
    },
  },
  {
    metadata: { name: 'folders', namespace: 'team-a' },
    spec: {
      generators: [{ git: { repoURL: 'https://git.example.com/apps.git', directories: [{ path: '*' }] } }],
      template: {
        metadata: { name: '{{path.basename}}' },
        spec: {
          project: '',
          sources: [
            { repoURL: 'https://git.example.com/apps.git', path: 'a', targetRevision: 'main' },
            { repoURL: 'https://git.example.com/apps.git', ref: 'values' },
          ],
          destination: { name: 'staging' },
          syncPolicy: { automated: {} },
        },
      },
    },
  },
];
const find = ({ name }: Record<string, unknown>) =>
  sets.find(({ metadata }) => metadata.name === name) ?? notFound('applicationsets', name);
const apps = [
  {
    metadata: { name: 'a-web', namespace: 'argocd', creationTimestamp: CREATED },
    spec: {
      project: 'web',
      source: { repoURL: 'https://git.example.com/a.git', path: 'a' },
      destination: {},
    },
    status: { sync: { status: 'Unknown' } },
  },
  { metadata: { name: 'b-web' }, spec: { project: '', destination: { name: 'b' } } },
];

const keys = [
  {
    keyID: '4AEE18F83AFDEB23',
    fingerprint: '5DE3E0509C47EA3CF04A42D34AEE18F83AFDEB23',
    subType: 'rsa2048',
    owner: 'GitHub',
    keyData: 'KEY',
    trust: 'unknown',
  },
  { keyID: 'D56C4FCA57A46444', subType: 'ed25519', owner: 'Someone <someone@example.com>' },
];
const certificates = [
  {
    serverName: 'git.example.com',
    certType: 'ssh',
    certSubType: 'ssh-rsa',
    certData: 'a2V5',
    certInfo: 'SHA256:x',
  },
  { serverName: 'a.example.com', certType: 'https', certSubType: 'rsa', certData: null, certInfo: 'CN=a' },
];

const answers = {
  'ApplicationSetService/Get': find,
  'ApplicationSetService/List': { items: sets },
  'ApplicationSetService/Create': (request: Record<string, unknown>) => Object(request['applicationset']),
  'ApplicationSetService/Delete': {},
  'ApplicationSetService/Generate': { applications: apps },
  'ApplicationSetService/Watch': [
    { type: 'ADDED', applicationSet: sets[1] },
    { type: 'MODIFIED', applicationSet: sets[0] },
    { type: 'DELETED', applicationSet: sets[0] },
  ],
  'GPGKeyService/List': { items: keys },
  'GPGKeyService/Get': ({ keyID }: Record<string, unknown>) =>
    keys.find((key) => key.keyID === keyID) ?? notFound('key', keyID),
  'GPGKeyService/Create': { created: { items: keys }, skipped: ['x'] },
  'GPGKeyService/Delete': {},
  'CertificateService/ListCertificates': { items: certificates },
  'CertificateService/CreateCertificate': (request: Record<string, unknown>) =>
    Object(request['certificates']),
  'CertificateService/DeleteCertificate': ({ hostNamePattern }: Record<string, unknown>) =>
    hostNamePattern === 'none' ? {} : { items: certificates },
};

const SET = `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: clusters
  labels: {team: a}
spec:
  generators:
  - list: {elements: [{cluster: production}]}
  template:
    metadata: {name: '{{cluster}}-web'}
    spec:
      project: web
      source: {repoURL: https://git.example.com/apps.git, path: web}
      destination: {server: https://production.example.com, namespace: web}
`;
const KNOWN_HOSTS = `# comment
git.example.com,10.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl

[git.example.com]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl comment
`;
const files = {
  'set.yaml': SET,
  'two.yaml': `${SET}---\n${SET.replace('name: clusters', 'name: folders\n  namespace: team-a')}`,
  'new.yaml': SET.replace('name: clusters', 'name: new'),
  'empty.yaml': '',
  'broken.yaml': 'a: [\n',
  key: 'PUBLIC KEY',
  known_hosts: KNOWN_HOSTS,
  'one.pem': RSA_CERTIFICATE,
  'all.pem': `text\n${RSA_CERTIFICATE}\n${EC_CERTIFICATE}${RSA_CERTIFICATE}`,
  'broken.pem': '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
};

const cases: Record<string, Case> = {};
const add = (args: string | string[], more: Partial<Case> = {}): void => {
  const list = typeof args === 'string' ? args.split(' ') : args;
  cases[`${Object.keys(cases).length} ${list.join(' ')}`] = { args: list, answers, files, ...more };
};

for (const args of [
  'appset',
  'appset list',
  'appset list -o json',
  'appset list -o yaml',
  'appset list -o name',
  'appset list -o=',
  'appset list -o xml',
  'appset list -l team=a -p web -p x -N team-a',
  'appset get',
  'appset get clusters',
  'appset get argocd/clusters --show-params',
  'appset get folders --show-params -N team-a',
  'appset get clusters -o yaml',
  'appset get clusters -o json',
  'appset get clusters -o xml',
  'appset get none',
  'appset create',
  'appset create set.yaml',
  'appset create set.yaml --upsert -N team-b',
  'appset create set.yaml --upsert --dry-run -o yaml',
  'appset create two.yaml --upsert -o json -N team-b',
  'appset create new.yaml --wait',
  'appset create new.yaml -o xml',
  'appset create missing.yaml',
  'appset create empty.yaml',
  'appset create broken.yaml',
  'appset generate',
  'appset generate set.yaml',
  'appset generate set.yaml -N team-a -o json',
  'appset generate set.yaml -o yaml',
  'appset generate set.yaml -o=',
  'appset generate set.yaml -o xml',
  'appset generate two.yaml',
  'appset generate empty.yaml',
  'appset delete',
  'appset delete clusters',
  'appset delete clusters argocd/folders -N team-a',
  'appset delete clusters --wait -y',
  'appset delete none --wait',
  'gpg',
  'gpg list',
  'gpg list -o json',
  'gpg list -o yaml',
  'gpg list -o xml',
  'gpg get',
  'gpg get 4AEE18F83AFDEB23',
  'gpg get 4AEE18F83AFDEB23 -o json',
  'gpg get 4AEE18F83AFDEB23 -o yaml',
  'gpg get 4AEE18F83AFDEB23 -o xml',
  'gpg get x',
  'gpg add',
  'gpg add --from key',
  'gpg add -f missing',
  'gpg rm',
  'gpg rm 4AEE18F83AFDEB23',
  'cert',
  'cert list',
  'cert list --sort type',
  'cert list --sort hostname --cert-type ssh',
  'cert list --sort x --hostname-pattern *.example.com',
  'cert list --cert-type x',
  'cert list -o json',
  'cert list -o yaml',
  'cert list -o xml',
  'cert rm',
  'cert rm *',
  'cert rm git.example.com --cert-type ssh --cert-sub-type ssh-rsa',
  'cert rm none',
  'cert add-tls',
  'cert add-tls git.example.com --from one.pem',
  'cert add-tls git.example.com --from all.pem --upsert',
  'cert add-tls git.example.com --from known_hosts',
  'cert add-tls git.example.com --from broken.pem',
  'cert add-tls git.example.com --from missing.pem',
  'cert add-ssh',
  'cert add-ssh --batch --from known_hosts',
  'cert add-ssh --batch --from known_hosts --upsert',
  'cert add-ssh --batch --from one.pem',
  'cert add-ssh --batch --from missing',
])
  add(args);

add('appset list', { answers: { 'ApplicationSetService/List': {} } });
add('appset list -o json', { answers: { 'ApplicationSetService/List': {} } });
add('appset generate set.yaml -o json', { answers: { 'ApplicationSetService/Generate': {} } });
add('appset generate set.yaml -o yaml', {
  answers: { 'ApplicationSetService/Generate': { applications: apps.slice(1) } },
});
add('appset create new.yaml --wait', {
  answers: {
    ...answers,
    'ApplicationSetService/Watch': [{ type: 'DELETED', applicationSet: sets[1] }],
  },
});
add('gpg list', { answers: { 'GPGKeyService/List': {} } });
add('gpg add -f key', { answers: { 'GPGKeyService/Create': { created: {} } } });
add('cert list', { answers: { 'CertificateService/ListCertificates': {} } });
add('cert add-tls git.example.com', { input: RSA_CERTIFICATE });
add('cert add-ssh --batch', { input: KNOWN_HOSTS });
for (const input of ['y\n', 'n\n']) {
  add('gpg rm 4AEE18F83AFDEB23 --prompts-enabled', { input });
  add('cert rm git.example.com --prompts-enabled', { input });
}

const CREATE: Pool = {
  upsert: [true],
  'dry-run': [true],
  output: ['json', 'yaml', 'wide', ''],
  'appset-namespace': ['team-a', 'argocd'],
};
for (let i = 0; i < 20; i++)
  add([
    'appset',
    'create',
    random.pick(['set.yaml', 'new.yaml', 'two.yaml']),
    ...randomFlags(random, CREATE, 3),
  ]);

compareWithOriginal('small-groups', cases);
