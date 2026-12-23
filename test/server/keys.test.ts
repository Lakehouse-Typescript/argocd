/** Certificates, GnuPG keys and notifications: the same answers and stored objects as the original. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { configMapOf, secretOf } from '../settings/fake-source.ts';
import { type Answer, asEverybody, compareScene, type Scene, type Step } from './scene.ts';

const USERS = [undefined, 'admin:login', 'alice:login'];
const config = { 'accounts.alice': 'login' };
const base64 = (text: string): string => Buffer.from(text).toString('base64');

const ED25519 = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const ECDSA =
  'AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=';

const PEM = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'server', 'certificate.pem'), 'utf8');

test('certificates', async (t) => {
  const path = '/api/v1/certificates';
  const create = (items: object[], as = 'admin:login', query = ''): Step => ({
    as,
    method: 'POST',
    path: path + query,
    body: { items },
  });
  const ssh = (serverName: string, certSubType: string, key: string): object => ({
    serverName,
    certType: 'ssh',
    certSubType,
    certData: base64(key),
  });
  const https = (serverName: string, pem = PEM): object => ({
    serverName,
    certType: 'https',
    certData: base64(pem),
  });
  /** The original answers with the certificates for HTTPS in random order. */
  const inOrder = (answer: Answer): Answer => {
    const { items } = answer.body as { items?: { certType: string; serverName: string }[] };
    items?.sort((a, b) =>
      a.certType === 'https' && b.certType === 'https' && a.serverName > b.serverName ? 1 : 0,
    );
    return answer;
  };
  const scene: Scene = {
    config,
    rbac: {
      'policy.csv': `p, alice, certificates, get, *, allow
p, alice, certificates, create, git.example.com, allow`,
    },
    objects: [
      configMapOf('argocd-ssh-known-hosts-cm', {
        ssh_known_hosts: `# comment\ngit.example.com ssh-ed25519 ${ED25519}\n[git.example.com]:2222 ecdsa-sha2-nistp256 ${ECDSA}\n`,
      }),
      configMapOf('argocd-tls-certs-cm', { 'tls.example.com': PEM, 'broken.example.com': 'nonsense' }),
    ],
    steps: [
      ...asEverybody(
        USERS,
        { path },
        { path: `${path}?hostNamePattern=git.*` },
        { path: `${path}?hostNamePattern=*.example.com&certType=https` },
        { path: `${path}?certType=ssh` },
        { path: `${path}?certType=ssh&certSubType=ssh-ed25519` },
        { path: `${path}?certType=other` },
        { path: `${path}?hostNamePattern=[` },
      ),
      create([ssh('new.example.com', 'ssh-ed25519', ED25519)]),
      create([ssh('new.example.com', 'ssh-ed25519', ED25519)]),
      create([ssh('new.example.com', 'ecdsa-sha2-nistp256', ECDSA)]),
      create([ssh('git.example.com', 'ssh-ed25519', ED25519)], 'alice:login'),
      create([ssh('other.example.com', 'ssh-ed25519', ED25519)], 'alice:login'),
      create([ssh('bad.example.com', 'ssh-ed25519', 'nonsense')]),
      create([ssh('bad.example.com', 'ssh-rsa', ED25519)]),
      create([https('new.example.com')]),
      create([https('new.example.com')]),
      create([https('tls.example.com', `${PEM}${PEM}`)]),
      create([https('tls.example.com', `${PEM}${PEM}`)], 'admin:login', '?upsert=true'),
      create([https('bad.example.com', 'nonsense')]),
      create([https('not a host')]),
      create([{ serverName: 'x.example.com', certType: 'other', certData: '' }]),
      create([]),
      { as: 'admin:login', method: 'POST', path, body: {} },
      { as: 'admin:login', path },
      { as: 'alice:login', method: 'DELETE', path: `${path}?hostNamePattern=git.example.com` },
      {
        as: 'admin:login',
        method: 'DELETE',
        path: `${path}?hostNamePattern=git.example.com&certType=ssh&certSubType=*`,
      },
      { as: 'admin:login', method: 'DELETE', path: `${path}?hostNamePattern=nothing.example.com` },
      { as: 'admin:login', method: 'DELETE', path: `${path}?hostNamePattern=new.example.com&certType=https` },
      { as: 'admin:login', method: 'DELETE', path },
      { as: 'admin:login', path },
    ],
  };
  await compareScene(t, 'certificates', scene, inOrder);
});

test('GnuPG keys', async (t) => {
  const path = '/api/v1/gpgkeys';
  const key = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'git', 'johndoe.asc'), 'utf8');
  const create = (body: unknown, as = 'admin:login', query = ''): Step => ({
    as,
    method: 'POST',
    path: path + query,
    body,
  });
  const id = 'FDC79815400D88A9';
  /** Our messages do not name the temporary file. */
  const withoutPath = (answer: Answer): Answer =>
    JSON.parse(JSON.stringify(answer).replace(/ \/tmp\/[^`]*gpg-public-key\d+/g, ''));
  const scene: Scene = {
    config,
    rbac: {
      'policy.csv': `p, alice, gpgkeys, get, *, allow
p, alice, gpgkeys, delete, ${id}, deny`,
    },
    steps: [
      ...asEverybody(USERS, { path }, { path: `${path}/${id}` }),
      create({ keyData: key }, 'alice:login'),
      create({ keyData: 'nonsense' }),
      create({ keyData: '' }),
      create({ keyData: key }),
      create({ keyData: key }),
      create({ keyData: key }, 'admin:login', '?upsert=true'),
      ...asEverybody(USERS, { path }, { path: `${path}/${id}` }, { path: `${path}/${id.toLowerCase()}` }),
      { as: 'admin:login', path: `${path}/nothing` },
      { as: 'alice:login', method: 'DELETE', path: `${path}?keyID=${id}` },
      { as: 'admin:login', method: 'DELETE', path: `${path}?keyID=nothing` },
      { as: 'admin:login', method: 'DELETE', path },
      { as: 'admin:login', method: 'DELETE', path: `${path}?keyID=${id}` },
      { as: 'admin:login', path },
    ],
  };
  await compareScene(t, 'gpg-keys', scene, withoutPath);
});

test('notifications', async (t) => {
  /** The original answers in random order. */
  const inOrder = (answer: Answer): Answer => {
    const { items } = answer.body as { items?: { name: string }[] };
    items?.sort((a, b) => (a.name < b.name ? -1 : 1));
    return answer;
  };
  const scene: Scene = {
    config,
    objects: [
      configMapOf('argocd-notifications-cm', {
        'service.slack': 'token: $slack-token\n',
        'service.webhook.example': 'url: https://hooks.example.com\n',
        'trigger.on-sync': '- when: app.status.sync.status == "Synced"\n  send: [synced]\n',
        'trigger.on-failure': '- when: "true"\n  send: [synced]\n',
        'template.synced': 'message: synced\n',
      }),
      secretOf('argocd-notifications-secret', { 'slack-token': 'hidden' }),
    ],
    steps: asEverybody(
      USERS,
      { path: '/api/v1/notifications/triggers' },
      { path: '/api/v1/notifications/services' },
      { path: '/api/v1/notifications/templates' },
    ),
  };
  await compareScene(t, 'notifications', scene, inOrder);
});
