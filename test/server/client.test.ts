/** The original's command line client with our server, over gRPC: it prints the same as with the original server. */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitHandler, serve, TestRepository, temporaryDirectory } from '../git/support.ts';
import { secretOf } from '../settings/fake-source.ts';
import { type Answer, compareScene, type Scene, type Step } from './scene.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
const skip = existsSync('/opt/oracle/bin/argocd') ? false : 'needs the program argocd of Argo CD v3.6.7';

const admin = (text: string, input?: string): Step => ({
  as: 'admin:login',
  command: text.split(' '),
  ...(input !== undefined && { input }),
});
const alice = (text: string): Step => ({ ...admin(text), as: 'alice:login' });
const nobody = (text: string): Step => ({ command: text.split(' ') });

const config = { 'accounts.alice': 'login, apiKey', 'accounts.robot': 'apiKey' };
const rbac = {
  'policy.csv': 'p, alice, projects, get, guestbook, allow\np, alice, repositories, get, *, allow',
};

/** The versions and the last digits of big numbers are not the same, and the original lists some things in random order. */
const comparable = (answer: Answer, { command = [] }: Step): Answer => {
  const lines = String(answer.body)
    .split('\n')
    .filter(
      (line) =>
        !/^\s+("argocd-server"|Kubectl|BuildDate|Git|Go|Compiler|Platform|Extra|Kustomize|Helm)|^argocd|^configHash/.test(
          line,
        ),
    );
  const isList = command.includes('list');
  const text = (isList ? lines.sort() : lines).join('\n');
  // The width of columns depends on the length of addresses.
  return { ...answer, body: text.replace(/ {2,}/g, '  ') };
};

const compare = (t: Parameters<typeof compareScene>[0], name: string, scene: Scene): Promise<void> =>
  compareScene(t, name, { config, rbac, ...scene }, comparable);

test('accounts with the client', { skip }, async (t) => {
  await compare(t, 'client-accounts', {
    steps: [
      nobody('login --username admin --password wrong'),
      nobody('login --username admin --password password'),
      nobody('account list'),
      nobody('account get-user-info'),
      nobody('account get-user-info -o json'),
      nobody('account generate-token --account robot --id one --expires-in 1h'),
      nobody('account get --account robot'),
      nobody('account delete-token --account robot one'),
      nobody('account can-i get clusters *'),
      nobody('account update-password --account alice --current-password password --new-password password2'),
      nobody('account update-password --account alice --current-password wrong --new-password password2'),
      nobody('account update-password --account alice --current-password password --new-password short'),
      nobody('logout <address>'),
      nobody('account list'),
      alice('account list'),
      alice('account can-i get projects guestbook'),
      alice('account can-i delete projects guestbook'),
      alice('account get --account robot'),
      nobody('version'),
      nobody('version -o json --short'),
    ],
  });
});

test('projects with the client', { skip }, async (t) => {
  await compare(t, 'client-projects', {
    steps: [
      admin(
        'proj create guestbook --description Guestbooks --dest https://kubernetes.default.svc,guestbook --src https://git.example.com/a',
      ),
      admin('proj create guestbook --description Other'),
      admin('proj create guestbook --description Other --upsert'),
      admin('proj list'),
      alice('proj list'),
      alice('proj get guestbook'),
      alice('proj get default'),
      alice('proj set guestbook --description Third'),
      admin('proj set guestbook --description Third'),
      admin('proj add-destination guestbook https://a.example.com web'),
      admin('proj add-destination guestbook https://a.example.com web'),
      admin('proj remove-destination guestbook https://a.example.com web'),
      admin('proj add-source guestbook https://git.example.com/b'),
      admin('proj allow-cluster-resource guestbook apps Deployment'),
      admin('proj role create guestbook ci'),
      admin('proj role add-policy guestbook ci -a get -o * -p allow'),
      admin('proj role add-policy guestbook ci -a fly -o *'),
      admin('proj role create-token guestbook ci -i one -e 1h'),
      admin('proj role list guestbook'),
      admin('proj role delete-token guestbook ci 5'),
      admin('proj windows add guestbook --kind allow --schedule 22/2/2/2/2 --duration 1h --applications *'),
      admin('proj windows add guestbook --kind allow --schedule nonsense --duration 1h --applications *'),
      admin('proj windows list guestbook'),
      admin('proj get guestbook'),
      admin('proj delete missing'),
      alice('proj delete guestbook'),
      admin('proj delete guestbook'),
      nobody('proj list'),
    ],
  });
});

test('repositories, keys and clusters with the client', { skip }, async (t) => {
  const root = temporaryDirectory();
  new TestRepository(join(root, 'web')).commit({ 'a.yaml': 'a: 1\n' });
  const git = await serve(gitHandler(root));
  const pem = join(FIXTURES, 'server', 'certificate.pem');
  const hosts = join(temporaryDirectory(), 'known-hosts');
  writeFileSync(
    hosts,
    'git.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n',
  );
  await compare(t, 'client-others', {
    places: { '<git>': git, '<pem>': pem, '<hosts>': hosts, '<asc>': join(FIXTURES, 'git', 'johndoe.asc') },
    objects: [
      secretOf(
        'remote',
        { name: 'remote', server: 'https://remote.example.com', config: '{"bearerToken":"hidden"}' },
        { 'argocd.argoproj.io/secret-type': 'cluster' },
      ),
    ],
    steps: [
      admin('repo add <git>/web --name web'),
      admin('repo add <git>/missing'),
      alice('repo add <git>/web'),
      admin('repo list'),
      alice('repo list -o json'),
      admin('repo get <git>/web'),
      admin('repo rm <git>/web'),
      admin('repo rm <git>/web'),
      admin('repocreds add https://git.example.com --username jane --password secret'),
      admin('repocreds add https://git.example.com --username joe --password secret'),
      admin('repocreds list'),
      alice('repocreds list'),
      admin('repocreds rm https://git.example.com'),
      admin('cert add-tls tls.example.com --from <pem>'),
      admin('cert add-ssh --batch --from <hosts>'),
      admin('cert list'),
      alice('cert list'),
      admin('cert rm tls.example.com --cert-type https'),
      admin('cert rm missing.example.com'),
      admin('gpg add --from <asc>'),
      admin('gpg list'),
      admin('gpg get FDC79815400D88A9'),
      admin('gpg rm FDC79815400D88A9'),
      admin('gpg rm FDC79815400D88A9'),
      admin('cluster list'),
      admin('cluster get https://remote.example.com'),
      admin('cluster get remote'),
      admin('cluster get missing'),
      admin('cluster rm remote -y'),
      admin('cluster rm remote -y'),
      admin('cluster rotate-auth missing'),
      alice('cluster list'),
    ],
  });
});
