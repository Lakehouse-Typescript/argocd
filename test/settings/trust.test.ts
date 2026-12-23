/** Random operations on certificates, SSH host keys and GnuPG keys, compared with the original. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseTlsCertificates } from '../../src/git/certs.ts';
import { Random, SEED } from '../support/conformance.ts';
import { compareDatabases, type Step } from './database-steps.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
const random = new Random(SEED);
const base64 = (text: string): string => Buffer.from(text).toString('base64');

const PEMS = parseTlsCertificates(readFileSync(join(FIXTURES, 'settings/subjects.pem'), 'utf8'));
const BROKEN_PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
const KNOWN_HOSTS = readFileSync(join(FIXTURES, 'git/ssh_known_hosts'), 'utf8');
const HOST_KEYS = KNOWN_HOSTS.split('\n')
  .filter((line) => line !== '' && !line.startsWith('#'))
  .map((line) => line.split(' '));

const HOSTS = [
  'git.example.com',
  'a.example.com',
  '[git.example.com]:2222',
  '10.0.0.1',
  'bad host',
  '-x',
  '',
  '[bad host]:22',
];
const PATTERNS = ['', '*', '*.example.com', '[git.example.com]:*', 'a.*', 'git.example.com', 'x', '[a'];
const TYPES = ['', '*', 'ssh', 'https', 'tls', 'other'];

const hostKeyLine = (): string => {
  const [host = '', type = '', data = ''] = random.pick(HOST_KEYS);
  return `${random.chance(0.5) ? host : random.pick(HOSTS.slice(0, 4))} ${type} ${data}`;
};

function certificate() {
  const certType = random.pick(['ssh', 'ssh', 'https', 'https', random.pick(TYPES)]);
  const [, type = '', data = ''] = random.pick(HOST_KEYS);
  const isSsh = certType === 'ssh';
  const serverName = random.pick(random.chance(0.7) ? HOSTS.slice(0, 4) : HOSTS);
  const text = isSsh
    ? random.pick([data, data, data, `${data} comment`, 'AAAA'])
    : random.pick([
        ...PEMS,
        `# x\n${PEMS[0]}\n${PEMS[1]}`,
        random.pick([BROKEN_PEM, 'nothing', `${PEMS[0]}\n${BROKEN_PEM}`]),
      ]);
  return {
    serverName,
    certType,
    certSubType: isSsh ? random.pick([type, type, 'ssh-rsa']) : '',
    certData: base64(text),
    certInfo: '',
  };
}

const selector = () => ({
  HostNamePattern: random.pick(PATTERNS),
  CertType: random.pick(TYPES),
  CertSubType: random.pick(['', '', '*', 'ssh-rsa', 'ssh-ed25519']),
});

test('certificates and SSH host keys', async () => {
  const step = (): Step =>
    random.pick<() => Step>([
      () => ({ Op: 'listCertificates', Selector: selector() }),
      () => ({ Op: 'listCertificates' }),
      () => ({ Op: 'removeCertificates', Selector: selector() }),
      () => ({
        Op: 'createCertificates',
        Certificates: Array.from({ length: random.int(4) }, certificate),
        Upsert: random.chance(0.5),
      }),
    ])();
  const cases = Array.from({ length: 300 }, () => {
    const lines = Array.from({ length: random.int(5) }, hostKeyLine);
    const hosts = ['git.example.com', 'a.example.com'].filter(() => random.chance(0.6));
    const ConfigMaps: Record<string, Record<string, string>> = {
      'argocd-ssh-known-hosts-cm': { ssh_known_hosts: ['# comment', ...lines, ''].join('\n') },
      'argocd-tls-certs-cm': Object.fromEntries(
        hosts.map((host) => [host, random.pick([...PEMS, PEMS.slice(0, 2).join('\n'), BROKEN_PEM, 'x'])]),
      ),
    };
    if (random.chance(0.05)) delete ConfigMaps[random.pick(Object.keys(ConfigMaps))];
    return { World: { ConfigMaps }, Steps: Array.from({ length: 6 }, step) };
  });
  await compareDatabases('certificates', cases);
});

test('GnuPG keys', async () => {
  const [john = '', jane = '', multi = '', garbage = ''] = ['johndoe', 'janedoe', 'multi', 'garbage'].map(
    (name) => readFileSync(join(FIXTURES, 'git', `${name}.asc`), 'utf8'),
  );
  const [johnId, janeId] = ['FDC79815400D88A9', 'F7842A5CEAA9C0B1'];
  const World = (data: Record<string, string>) => ({ ConfigMaps: { 'argocd-gpg-keys-cm': data } });
  const all: Step[] = [
    { Op: 'listKeys' },
    { Op: 'addKey', KeyData: john },
    { Op: 'addKey', KeyData: multi },
    { Op: 'addKey', KeyData: garbage },
    { Op: 'listKeys' },
    { Op: 'deleteKey', Name: johnId },
    { Op: 'deleteKey', Name: 'FFFFFFFFFFFFFFFF' },
    { Op: 'listKeys' },
  ];
  await compareDatabases(
    'gpg-keys',
    [
      { World: World({}), Steps: all },
      { World: World({ [janeId]: jane }), Steps: [{ Op: 'listKeys' }] },
      { World: World({ [johnId]: jane }), Steps: [{ Op: 'listKeys' }] },
      { World: World({ x: jane }), Steps: [{ Op: 'listKeys' }] },
      { World: World({ [janeId]: garbage }), Steps: [{ Op: 'listKeys' }] },
      { World: World({ [janeId]: multi }), Steps: [{ Op: 'listKeys' }] },
      {
        World: {},
        Steps: [{ Op: 'listKeys' }, { Op: 'addKey', KeyData: john }, { Op: 'deleteKey', Name: 'x' }],
      },
    ],
    { serial: true },
  );
});
