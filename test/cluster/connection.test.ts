/** Kubeconfig files, cluster secrets and error answers, compared with client-go and the original. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ClusterConfig } from '../../src/api/types.ts';
import { isTransient, KubernetesApiError } from '../../src/cluster/api-error.ts';
import { KubeClient } from '../../src/cluster/client.ts';
import {
  type ClusterConnection,
  connectionForCluster,
  inClusterConnection,
  inClusterNamespace,
} from '../../src/cluster/config.ts';
import {
  contextNamespace,
  loadKubeconfig,
  parseKubeconfig,
  selectConnection,
} from '../../src/cluster/kubeconfig.ts';
import { ArgoError } from '../../src/errors.ts';
import { parseJson, stringifyJson } from '../../src/json/index.ts';
import type { KubernetesObject } from '../../src/kube/types.ts';
import { originalAnswers } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { FakeApiServer } from './support/fake-api-server.ts';
import { CLUSTER_ORACLE } from './support/k3s.ts';

const base64 = (text: string): string => Buffer.from(text).toString('base64');

/** A connection in the form of the oracle. */
function describeConnection(connection: ClusterConnection): object {
  const { config, server, tokenFile = '', impersonate } = connection;
  const { tlsClientConfig: tls, execProviderConfig: exec } = config;
  return {
    server,
    username: config.username ?? '',
    password: config.password ?? '',
    token: config.bearerToken ?? '',
    tokenFile,
    insecure: tls.insecure,
    serverName: tls.serverName ?? '',
    ca: tls.caData ?? null,
    cert: tls.certData ?? null,
    key: tls.keyData ?? null,
    disableCompression: config.disableCompression ?? false,
    impersonate: {
      userName: impersonate?.userName ?? '',
      uid: impersonate?.uid ?? '',
      groups: impersonate?.groups?.length ? impersonate.groups : null,
      extra: Object.keys(impersonate?.extra ?? {}).length > 0 ? impersonate?.extra : null,
    },
    ...(config.proxyUrl ? { proxy: config.proxyUrl } : {}),
    ...(exec
      ? {
          exec: {
            command: exec.command ?? '',
            args: exec.args?.length ? exec.args : null,
            env: exec.env ?? {},
            apiVersion: exec.apiVersion ?? '',
            installHint: exec.installHint ?? '',
            provideClusterInfo: exec.provideClusterInfo ?? false,
            interactiveMode: connection.interactiveMode ?? 'Never',
            config: exec.config ?? null,
          },
        }
      : {}),
  };
}

interface KubeconfigCase {
  files: Record<string, string>;
  paths: string[];
  context?: string;
  cluster?: string;
  user?: string;
}

const cluster = (fields: string, name = 'one'): string =>
  `clusters:\n- name: ${name}\n  cluster:\n    server: https://one.example.com:6443\n${fields}`;
const user = (fields: string): string => `users:\n- name: me\n  user:\n${fields}`;
const context = `contexts:\n- name: main\n  context: {cluster: one, user: me, namespace: guestbook}\ncurrent-context: main\n`;
const single = (text: string, changes: Partial<KubeconfigCase> = {}): KubeconfigCase => ({
  files: { config: text, 'ca.crt': 'CA', 'tls.crt': 'CERT', 'tls.key': 'KEY', token: 'from-file' },
  paths: ['config'],
  ...changes,
});
const withUser = (fields: string): KubeconfigCase => single(context + cluster('') + user(fields));
const execUser = (fields: string): KubeconfigCase => withUser(`    exec:\n${fields}`);

const KUBECONFIGS: KubeconfigCase[] = [
  withUser('    token: abc\n'),
  withUser('    tokenFile: token\n'),
  withUser('    token: abc\n    tokenFile: token\n'),
  withUser('    username: admin\n    password: secret\n'),
  withUser('    token: abc\n    username: admin\n'),
  withUser('    client-certificate: tls.crt\n    client-key: tls.key\n'),
  withUser(`    client-certificate-data: ${base64('CERT')}\n    client-key-data: ${base64('KEY')}\n`),
  withUser(
    `    client-certificate-data: ${base64('CERT')}\n    client-certificate: tls.crt\n    client-key: tls.key\n`,
  ),
  withUser(
    `    client-certificate: tls.crt\n    client-key-data: ${base64('KEY')}\n    client-key: tls.key\n`,
  ),
  withUser('    client-certificate: tls.crt\n'),
  withUser('    client-certificate: missing.crt\n    client-key: missing.key\n'),
  withUser('    as: jane\n    as-uid: "7"\n    as-groups: [a, b]\n    as-user-extra: {scopes: [x, z]}\n'),
  withUser('    as-groups: [a]\n'),
  withUser('    as-uid: "7"\n'),
  execUser('      command: aws\n      apiVersion: client.authentication.k8s.io/v1beta1\n'),
  execUser('      command: aws\n      apiVersion: client.authentication.k8s.io/v1\n'),
  execUser(
    '      command: ./bin/plugin\n      args: [a, "1"]\n      env: [{name: A, value: b}]\n      apiVersion: client.authentication.k8s.io/v1\n      interactiveMode: Never\n      installHint: install it\n      provideClusterInfo: true\n',
  ),
  execUser(
    '      command: /usr/bin/plugin\n      apiVersion: client.authentication.k8s.io/v1\n      interactiveMode: Sometimes\n',
  ),
  execUser('      env: [{value: b}]\n'),
  single(context + cluster('')),
  single(context + cluster('    certificate-authority: ca.crt\n    tls-server-name: other.example.com\n')),
  single(context + cluster(`    certificate-authority-data: ${base64('CA')}\n`)),
  single(
    context + cluster(`    certificate-authority-data: ${base64('CA')}\n    certificate-authority: ca.crt\n`),
  ),
  single(context + cluster('    certificate-authority: missing.crt\n')),
  single(context + cluster('    insecure-skip-tls-verify: true\n    disable-compression: true\n')),
  single(context + cluster('    proxy-url: socks5://proxy.example.com:1080\n')),
  single(context + cluster('    proxy-url: ftp://proxy.example.com\n')),
  single(
    `${context}clusters:\n- name: one\n  cluster: {server: "http://one.example.com"}\n${user('    token: abc\n')}`,
  ),
  single(`${context}clusters:\n- name: one\n  cluster: {insecure-skip-tls-verify: true}\n`),
  single(`${context}clusters:\n- name: other\n  cluster: {server: "https://other.example.com"}\n`),
  single(`current-context: missing\n${cluster('')}`),
  single(''),
  single(context + cluster(''), { context: 'missing' }),
  single(context + cluster(''), { user: 'missing' }),
  single(context + cluster(''), { cluster: 'missing' }),
  single(
    `${context}clusters:\n- {name: one, cluster: {server: "https://a"}}\n- {name: two, cluster: {server: "https://b"}}\n`,
    {
      cluster: 'two',
    },
  ),
  {
    files: {
      first: `${context}${cluster('    tls-server-name: first\n')}`,
      second: `current-context: other\n${cluster('    insecure-skip-tls-verify: true\n')}${user('    token: abc\n')}`,
    },
    paths: ['first', 'missing', 'second'],
  },
];

test('kubeconfig files give the same connection or the same error', (t) => {
  const recorded = '/tmp/argocd-typescript-kubeconfig';
  const calls = KUBECONFIGS.map((item) => ({ op: 'kubeconfig', p: { ...item, directory: recorded } }));
  const answers = originalAnswers('cluster/kubeconfig', calls, CLUSTER_ORACLE);
  const directory = mkdtempSync(join(tmpdir(), 'kubeconfig-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const describe = ({ files, paths, ...overrides }: KubeconfigCase, place: string): object => {
    mkdirSync(place);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(place, name), text);
    const KUBECONFIG = paths.map((path) => join(place, path)).join(':');
    try {
      const kubeconfig = loadKubeconfig({ env: { KUBECONFIG } });
      const connection = describeConnection(selectConnection(kubeconfig, overrides));
      return {
        result: { ...connection, namespace: contextNamespace(kubeconfig, overrides.context) || 'default' },
      };
    } catch (error) {
      if (!(error instanceof ArgoError)) throw error;
      return { error: error.message };
    }
  };
  const problems = KUBECONFIGS.flatMap((item, index) => {
    const place = join(directory, String(index));
    const text = stringifyJson(describe(item, place)).replaceAll(place, recorded);
    return differences(parseJson(text), answers[index], `case ${index}`);
  });
  assert.deepEqual(problems, []);
});

test('a kubeconfig that is no kubeconfig is refused', () => {
  const twice = 'clusters: [{name: one, cluster: {server: a}}, {name: one, cluster: {server: b}}]';
  assert.throws(() => parseKubeconfig(twice), { message: 'duplicate name "one" in list clusters' });
  assert.throws(() => parseKubeconfig('[]'), { code: 'CONFIG_INVALID' });
  assert.throws(() => loadKubeconfig({ path: '/does/not/exist' }), {
    message: 'stat /does/not/exist: no such file or directory',
  });
});

test('cluster secrets give the same connection or the same error', () => {
  const tls = { insecure: false };
  const configs: ClusterConfig[] = [
    { tlsClientConfig: tls },
    { tlsClientConfig: { insecure: true, serverName: 'other.example.com' }, bearerToken: 'abc' },
    {
      tlsClientConfig: { insecure: false, caData: base64('CA'), certData: base64('C'), keyData: base64('K') },
    },
    { tlsClientConfig: tls, username: 'admin', password: 'secret', disableCompression: true },
    { tlsClientConfig: tls, bearerToken: 'abc', proxyUrl: 'http://proxy.example.com:3128' },
    { tlsClientConfig: tls, bearerToken: 'abc', proxyUrl: 'socks5://proxy.example.com' },
    { tlsClientConfig: tls, bearerToken: 'abc', proxyUrl: 'ftp://proxy.example.com' },
    {
      tlsClientConfig: tls,
      username: 'admin',
      bearerToken: 'abc',
      execProviderConfig: {
        command: 'plugin',
        args: ['a', 'b'],
        env: { A: 'b' },
        apiVersion: 'client.authentication.k8s.io/v1beta1',
        installHint: 'install it',
      },
    },
  ];
  const clusters = configs.map((config) => ({ server: 'https://one.example.com', config }));
  const calls = clusters.map((p) => ({ op: 'cluster-config', p }));
  const answers = originalAnswers('cluster/cluster-config', calls, CLUSTER_ORACLE);
  const problems = clusters.flatMap((item, index) => {
    let actual: object;
    try {
      actual = { result: describeConnection(connectionForCluster(item)) };
    } catch (error) {
      actual = { error: (error as Error).message };
    }
    return differences(actual, answers[index], `case ${index}`);
  });
  assert.deepEqual(problems, []);
});

test('the service account of a pod is used inside of the cluster', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'service-account-'));
  t.after(() => rmSync(directory, { recursive: true }));
  writeFileSync(join(directory, 'token'), 'abc');
  const env = { KUBERNETES_SERVICE_HOST: 'fd00::1', KUBERNETES_SERVICE_PORT: '443' };
  const own = inClusterConnection({ env, directory });
  assert.deepEqual(own, {
    server: 'https://[fd00::1]:443',
    config: { bearerToken: 'abc', tlsClientConfig: { insecure: false } },
    tokenFile: join(directory, 'token'),
  });
  writeFileSync(join(directory, 'ca.crt'), 'CA');
  const server = 'https://kubernetes.default.svc';
  const tlsClientConfig = { insecure: false };
  assert.equal(
    connectionForCluster({ server, config: { tlsClientConfig } }, { env, directory }).config.tlsClientConfig
      .caData,
    base64('CA'),
  );
  const other = connectionForCluster(
    { server, config: { tlsClientConfig, bearerToken: 'other' } },
    { env, directory },
  );
  assert.deepEqual([other.config.bearerToken, other.tokenFile], ['other', undefined]);
  assert.throws(() => inClusterConnection({ env: {}, directory }), {
    code: 'CONFIG_INVALID',
    message:
      'unable to load in-cluster configuration, KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT must be defined',
  });
});

test('the namespace of a pod is used inside of the cluster', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'service-account-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const env = { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' };
  const namespace = (more: NodeJS.ProcessEnv = {}) =>
    inClusterNamespace({ env: { ...env, ...more }, directory });
  assert.equal(namespace(), undefined, 'there is no token');
  writeFileSync(join(directory, 'token'), 'abc');
  assert.equal(namespace(), 'default');
  writeFileSync(join(directory, 'namespace'), 'argocd\n');
  assert.equal(namespace(), 'argocd');
  assert.equal(namespace({ POD_NAMESPACE: 'other' }), 'other');
  assert.equal(namespace({ KUBERNETES_SERVICE_HOST: '' }), undefined);
});

test('failure answers give the same errors', async (t) => {
  const json = { 'Content-Type': 'application/json' };
  const plain = { 'Content-Type': 'text/plain; charset=utf-8' };
  const statusOf = (code: number, reason: string, message: string, details = {}): string =>
    stringifyJson({ kind: 'Status', apiVersion: 'v1', status: 'Failure', code, reason, message, details });
  const statuses: [number, string, string, object?][] = [
    [404, 'NotFound', 'things.example.com "a" not found', { name: 'a', kind: 'things' }],
    [409, 'AlreadyExists', 'things.example.com "a" already exists'],
    [409, 'Conflict', 'Operation cannot be fulfilled on things "a"'],
    [409, 'Conflict', 'Operation cannot be fulfilled on resourcequotas "a"'],
    [403, 'Forbidden', 'things "a" is forbidden: User "x" cannot get things'],
    [403, 'Forbidden', 'things "a" is forbidden: exceeded quota: compute, requested: cpu=1'],
    [422, 'Invalid', 'Thing "a" is invalid: spec: Required value'],
    [500, 'InternalError', 'Internal error occurred: failed calling webhook "x"'],
    [500, '', 'dial tcp 10.0.0.1:443: i/o timeout'],
    [500, 'ServerTimeout', 'try again'],
    [503, 'ServiceUnavailable', 'down'],
    [504, 'Timeout', 'Timeout: request did not complete'],
    [400, 'BadRequest', 'the body is wrong'],
    [400, 'BadRequest', 'net/http: TLS handshake timeout'],
    [410, 'Expired', 'too old resource version: 1 (2)'],
    [410, 'Gone', ''],
    [401, 'Unauthorized', 'Unauthorized'],
    [418, '', ''],
  ];
  const cases = [
    ...statuses.map(([status, reason, message, details]) => ({
      method: 'GET',
      status,
      header: json,
      body: statusOf(status, reason, message, details),
    })),
    ...[400, 401, 403, 404, 405, 406, 409, 410, 413, 415, 418, 422, 429, 500, 501, 502, 503, 504].flatMap(
      (status) => [
        { method: 'GET', status, header: plain, body: ' upstream says no\n' },
        { method: 'LIST', status, header: json, body: '{"message": "not a status"}' },
        { method: 'POST', status, header: plain, body: '' },
        {
          method: 'DELETE',
          status,
          header: { 'Content-Type': 'text/html' },
          body: `<html>${'x'.repeat(3000)}`,
        },
      ],
    ),
    { method: 'PUT', status: 500, header: {}, body: 'untyped' },
  ];
  const calls = cases.map((p) => ({ op: 'response', p }));
  const answers = originalAnswers('cluster/response', calls, CLUSTER_ORACLE);
  const api = await FakeApiServer.start();
  t.after(() => api.close());
  const client = new KubeClient(api.connection, { qps: 1000, burst: 1000 });
  t.after(() => client.close());
  const type = { group: 'example.com', version: 'v1', name: 'things' };
  const object: KubernetesObject = { apiVersion: 'example.com/v1', kind: 'Thing', metadata: { name: 'a' } };
  const namespace = 'default';
  const run: Record<string, () => Promise<unknown>> = {
    GET: () => client.get(type, 'a', { namespace }),
    LIST: () => client.list(type, { namespace }),
    POST: () => client.create(type, object, { namespace }),
    PUT: () => client.update(type, object, { namespace }),
    DELETE: () => client.delete(type, 'a', { namespace }),
  };
  const problems: string[] = [];
  for (const [index, { method, status, header, body }] of cases.entries()) {
    api.intercept = () => ({ status, body, headers: header });
    const error = await run[method]?.().catch((reason: unknown) => reason);
    assert.ok(error instanceof KubernetesApiError);
    const actual = {
      message: error.message,
      reason: error.reason,
      code: error.statusCode,
      retryable: isTransient(error),
    };
    problems.push(
      ...differences({ result: actual }, answers[index], `${method} ${status} ${body.slice(0, 80)}`),
    );
  }
  assert.deepEqual(problems, []);
});

test('errors of the connection may go away', async (t) => {
  assert.equal(isTransient(undefined), false);
  assert.equal(isTransient(new ArgoError('INTERNAL', 'broken')), false);
  const api = await FakeApiServer.start();
  const client = new KubeClient(api.connection);
  t.after(() => client.close());
  await api.close();
  const error = await client
    .create({ group: '', version: 'v1', name: 'pods' }, {})
    .catch((reason: unknown) => reason);
  assert.equal(isTransient(error), true);
});
