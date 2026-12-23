import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { sleep } from '../../src/async.ts';
import { CommitServer, commitMetrics } from '../../src/commit/index.ts';
import type { CommitHydratedManifestsRequest } from '../../src/commit/types.ts';
import { createLogger } from '../../src/log.ts';
import { MetricsRegistry } from '../../src/metrics/registry.ts';
import { command, gitHandler, serve, temporaryDirectory } from '../git/support.ts';
import { importStream, REPO_URL, Remote, requestFor } from './remote.ts';

/** Where the service puts its clones. Nothing may be left there. */
const TEMP = temporaryDirectory();

before(() => {
  process.env.TMPDIR = TEMP;
});

const clones = (): string[] => readdirSync(TEMP).filter((name) => name.startsWith('argocd-commit-'));

const newRemote = (env = {}): Remote =>
  new Remote(importStream([{ branch: 'main', files: { 'README.md': 'hello\n' } }]), env);

const manifest = (value: string): { manifestJSON: string }[] => [
  { manifestJSON: JSON.stringify({ kind: 'ConfigMap', data: { value } }) },
];

/** A program called `git` that runs some shell commands before the real one. */
function wrapGit(script: string): { PATH: string } {
  const directory = temporaryDirectory();
  const git = command('/', 'sh', ['-c', 'command -v git']);
  writeFileSync(join(directory, 'git'), `#!/bin/sh\n${script}\nexec ${git} "$@"\n`, { mode: 0o755 });
  return { PATH: `${directory}:${process.env.PATH}` };
}

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 1000 && !existsSync(path); i++) await sleep(10);
  assert.ok(existsSync(path), `${path} exists`);
}

/** The subject lines of a branch, oldest first. */
const history = (remote: Remote, branch: string): string[] =>
  remote.git(['log', '--reverse', '--format=%s', branch]).split('\n');

test('rejects incomplete requests', async () => {
  const service = newRemote().service();
  const cases: [CommitHydratedManifestsRequest, string][] = [
    [{}, 'repo is required'],
    [{ repo: { repo: '' } }, 'repo URL is required'],
    [{ repo: { repo: REPO_URL } }, 'target branch is required'],
    [{ repo: { repo: REPO_URL }, targetBranch: 'main' }, 'sync branch is required'],
  ];
  for (const [request, message] of cases) {
    await assert.rejects(service.commitHydratedManifests(request), { code: 'INVALID_ARGUMENT', message });
  }
});

test('creates the branches and writes everything next to the manifests', async () => {
  const remote = newRemote();
  const { hydratedSha = '' } = await remote.service().commitHydratedManifests(
    requestFor({
      paths: [
        { path: 'app/config', manifests: manifest('1'), commands: ['helm template .'] },
        { path: '.', manifests: manifest('2') },
      ],
      dryCommitMetadata: {
        author: 'Test <test@example.com>',
        date: '2025-06-01T12:34:56Z',
        message: 'a\n\nb',
      },
    }),
  );
  assert.deepEqual(history(remote, 'env/dev'), ['Initial commit for env/dev']);
  assert.deepEqual(history(remote, 'env/dev-next'), ['Initial commit for env/dev', 'hydrate']);
  assert.equal(remote.git(['rev-parse', 'env/dev-next']), hydratedSha);
  assert.equal(remote.note(hydratedSha), '{"drySha":"dry-1"}');
  const readme = `# ${REPO_URL} dry-1`;
  const source = `{\n  "repoURL": "${REPO_URL}",\n  "drySha": "dry-1"`;
  assert.deepEqual(remote.files('env/dev-next'), {
    '.gitattributes': '**/README.md linguist-generated=true\n**/hydrator.metadata linguist-generated=true',
    'README.md': readme,
    'app/config/README.md': readme,
    'app/config/hydrator.metadata': `${source},\n  "commands": [\n    "helm template ."\n  ]\n}`,
    'app/config/manifest.yaml': 'data:\n  value: "1"\nkind: ConfigMap',
    // The path `.` has the last word at the top of the repository.
    'hydrator.metadata': `${source}\n}`,
    'manifest.yaml': 'data:\n  value: "2"\nkind: ConfigMap',
  });
});

test('uses the author of the request', async () => {
  const cases: [Partial<CommitHydratedManifestsRequest>, string][] = [
    [{}, 'Argo CD <argo-cd@example.com>'],
    [{ authorName: 'My Bot', authorEmail: 'bot@example.com' }, 'My Bot <bot@example.com>'],
    [{ authorEmail: 'bot@example.com' }, 'Argo CD <bot@example.com>'],
  ];
  for (const [changes, author] of cases) {
    const remote = newRemote();
    await remote.service().commitHydratedManifests(requestFor(changes));
    assert.equal(remote.git(['log', '-1', '--format=%an <%ae>', 'env/dev-next']), author);
  }
});

test('makes no commit when the manifests did not change', async () => {
  const remote = newRemote();
  const service = remote.service();
  const first = await service.commitHydratedManifests(requestFor());
  const refs = remote.refs();
  assert.deepEqual(await service.commitHydratedManifests(requestFor()), first);
  assert.deepEqual(remote.refs(), refs, 'the same dry commit again');
  assert.deepEqual(await service.commitHydratedManifests(requestFor({ drySha: 'dry-2' })), first);
  assert.equal(remote.note(first.hydratedSha ?? ''), '{"drySha":"dry-2"}');
  assert.deepEqual(await service.commitHydratedManifests(requestFor({ drySha: 'dry-3', paths: [] })), first);
  assert.equal(remote.note(first.hydratedSha ?? ''), '{"drySha":"dry-3"}');
  assert.deepEqual(history(remote, 'env/dev-next'), ['Initial commit for env/dev', 'hydrate']);
});

test('keeps files that no path of the request replaces', async () => {
  const files = { 'other/file.txt': 'x\n', 'app/old.yaml': 'kind: Old\n' };
  const remote = new Remote(importStream([{ branch: 'env/dev-next', files }]));
  await remote.service().commitHydratedManifests(requestFor());
  const names = Object.keys(remote.files('env/dev-next'));
  assert.ok(
    names.includes('other/file.txt') && names.includes('app/old.yaml') && names.includes('app/manifest.yaml'),
  );
});

test('writes to a path that looks like an option', async () => {
  const remote = newRemote();
  await remote
    .service()
    .commitHydratedManifests(requestFor({ paths: [{ path: '-x', manifests: manifest('1') }] }));
  assert.equal(remote.files('env/dev-next')['-x/manifest.yaml'], 'data:\n  value: "1"\nkind: ConfigMap');
});

test('marks the files at every depth as generated', async () => {
  const remote = newRemote();
  await remote.service().commitHydratedManifests(requestFor());
  const directory = temporaryDirectory();
  command(directory, 'git', ['clone', '--quiet', '--branch', 'env/dev-next', remote.directory, 'clone']);
  const check = (path: string): string =>
    command(join(directory, 'clone'), 'git', ['check-attr', 'linguist-generated', path]);
  for (const path of ['README.md', 'hydrator.metadata', 'app/README.md', 'a/b/c/hydrator.metadata']) {
    assert.equal(check(path), `${path}: linguist-generated: true`);
  }
  assert.equal(check('app/manifest.yaml'), 'app/manifest.yaml: linguist-generated: unspecified');
});

test('commits for several branches at the same time', async () => {
  const remote = newRemote();
  // Every service has its own locks, like the replicas of a server.
  const services = [remote.service(), remote.service()];
  const stages = ['dev', 'staging', 'prod', 'qa', 'test'];
  const answers = await Promise.all(
    stages.map((stage, index) =>
      services[index % 2]?.commitHydratedManifests(
        requestFor({ syncBranch: `env/${stage}`, targetBranch: `env/${stage}-next`, drySha: `dry-${stage}` }),
      ),
    ),
  );
  for (const [index, stage] of stages.entries()) {
    const commit = answers[index]?.hydratedSha ?? '';
    assert.equal(remote.git(['rev-parse', `env/${stage}-next`]), commit);
    assert.equal(remote.note(commit), `{"drySha":"dry-${stage}"}`);
  }
});

test('commits to one branch one after the other', async () => {
  const remote = newRemote();
  const service = remote.service();
  const send = (value: string, url = REPO_URL): Promise<{ hydratedSha?: string }> =>
    service.commitHydratedManifests(
      requestFor({
        repo: { repo: url },
        drySha: `dry-${value}`,
        commitMessage: value,
        paths: [{ path: `app-${value}`, manifests: manifest(value) }],
      }),
    );
  const answers = await Promise.all([send('1'), send('2'), send('3'), send('4')]);
  assert.equal(new Set(answers.map(({ hydratedSha }) => hydratedSha)).size, 4);
  assert.deepEqual(history(remote, 'env/dev-next').slice(1).sort(), ['1', '2', '3', '4']);
  for (const [index, { hydratedSha = '' }] of answers.entries()) {
    assert.equal(remote.note(hydratedSha), `{"drySha":"dry-${index + 1}"}`);
  }
});

test('an aborted request leaves nothing behind and does not disturb the next one', async () => {
  const marker = join(temporaryDirectory(), 'fetching');
  // Only the first fetch hangs.
  const wrapper = wrapGit(
    `if [ "$1" = fetch ] && [ ! -e ${marker} ]; then touch ${marker}; exec sleep 60; fi`,
  );
  const remote = newRemote(wrapper);
  const service = remote.service();
  const abort = new AbortController();
  const first = service.commitHydratedManifests(requestFor(), { signal: abort.signal });
  const second = service.commitHydratedManifests(requestFor({ drySha: 'dry-2' }));
  const waiting = new AbortController();
  const third = service.commitHydratedManifests(requestFor({ drySha: 'dry-3' }), { signal: waiting.signal });
  const failures = Promise.all([
    assert.rejects(first, { code: 'ABORTED' }),
    assert.rejects(third, { code: 'ABORTED' }),
  ]);
  await waitForFile(marker);
  assert.equal(clones().length, 1);
  waiting.abort();
  abort.abort();
  await failures;
  const { hydratedSha = '' } = await second;
  assert.equal(remote.note(hydratedSha), '{"drySha":"dry-2"}');
  assert.deepEqual(history(remote, 'env/dev-next'), ['Initial commit for env/dev', 'hydrate']);
  assert.deepEqual(clones(), []);
});

test('finishes a push and its note although the request was aborted', async () => {
  const remote = newRemote();
  await remote.service().commitHydratedManifests(requestFor({ paths: [] }));
  const marker = join(temporaryDirectory(), 'pushing');
  const hook = join(remote.directory, 'hooks', 'pre-receive');
  mkdirSync(join(remote.directory, 'hooks'), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\nsleep 0.3\n`);
  chmodSync(hook, 0o755);
  const abort = new AbortController();
  const request = requestFor({ drySha: 'dry-2' });
  const answer = remote.service().commitHydratedManifests(request, { signal: abort.signal });
  await waitForFile(marker);
  abort.abort();
  const { hydratedSha = '' } = await answer;
  assert.equal(remote.git(['rev-parse', 'env/dev-next']), hydratedSha);
  assert.equal(remote.note(hydratedSha), '{"drySha":"dry-2"}');
});

test('refuses a branch that would replace the configuration of Git', async () => {
  const sentinels = temporaryDirectory();
  const touch = (name: string, then: string): string => `"touch ${sentinels}/${name}; ${then}"`;
  const config = `[core]\n\tfsmonitor = ${touch('fsmonitor', 'false')}\n[remote "origin"]\n\turl = .
\tuploadpack = ${touch('uploadpack', 'git-upload-pack')}\n\treceivepack = ${touch('receivepack', 'git-receive-pack')}\n`;
  const attack = {
    HEAD: 'ref: refs/heads/main\n',
    'objects/keep': '',
    'refs/keep': '',
    config,
    'hydrator.metadata': { link: '.git/HEAD' },
  };
  const remote = new Remote(
    importStream([
      { branch: 'env/dev', files: { a: '' } },
      { branch: 'env/dev-next', files: attack },
    ]),
  );
  const refs = remote.refs();
  await assert.rejects(remote.service().commitHydratedManifests(requestFor()), {
    message:
      'failed to write manifests: failed to write top-level hydrator metadata: failed to create hydrator metadata file: ' +
      'openat hydrator.metadata: path is inside of a .git directory',
  });
  assert.deepEqual(readdirSync(sentinels), []);
  assert.deepEqual(remote.refs(), refs);
});

test('keeps the password of a URL out of files, logs, metrics and errors', async () => {
  const url = 'https://jane:s3cret@git.example.com/guestbook.git';
  const remote = newRemote();
  const config = String(remote.env['GIT_CONFIG_GLOBAL']);
  writeFileSync(config, readFileSync(config, 'utf8').replace(REPO_URL, url));
  const lines: string[] = [];
  const registry = new MetricsRegistry();
  const service = remote.service({
    metrics: commitMetrics(registry),
    logger: createLogger({ level: 'debug', write: (line) => lines.push(line) }),
  });
  await service.commitHydratedManifests(requestFor({ repo: { repo: url } }));
  const metadata = remote.files('env/dev-next')['app/hydrator.metadata'] ?? '';
  assert.equal(JSON.parse(metadata).repoURL, REPO_URL);
  const server = await serve((_request, response) => response.writeHead(404).end());
  const missing = `${server.replace('://', '://jane:s3cret@')}/missing.git`;
  await assert.rejects(
    service.commitHydratedManifests(requestFor({ repo: { repo: missing } })),
    (error: Error) => {
      assert.match(error.message, /missing\.git/);
      lines.push(error.message);
      return true;
    },
  );
  assert.ok(lines.some((line) => line.includes('remote add origin')));
  for (const text of [...lines, registry.render(), ...Object.values(remote.files('env/dev-next'))]) {
    assert.doesNotMatch(text, /s3cret/);
  }
});

test('a server sends credentials, counts requests, and stops them when it is closed', async () => {
  const remote = newRemote();
  remote.git(['config', 'http.receivepack', 'true']);
  const authorization = `Basic ${Buffer.from('jane:s3cret').toString('base64')}`;
  const root = join(remote.directory, '..');
  const url = await serve(gitHandler(root, (request) => request.headers.authorization === authorization));
  const repo = { repo: `${url}/remote.git`, username: 'jane', password: 's3cret' };
  const registry = new MetricsRegistry();
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const server = await CommitServer.start({ env, metrics: commitMetrics(registry) });

  const { hydratedSha = '' } = await server.commitHydratedManifests(requestFor({ repo }));
  assert.equal(remote.note(hydratedSha), '{"drySha":"dry-1"}');
  const wrong = { ...repo, password: 'wrong' };
  await assert.rejects(
    server.commitHydratedManifests(requestFor({ repo: wrong })),
    /^ArgoError: failed to init git client: failed to clone repo: /,
  );
  const metrics = registry.render();
  const line = (name: string, labels: string): string =>
    `argocd_commitserver_${name}{repo="${repo.repo}"${labels}}`;
  for (const expected of [
    `${line('commit_pending_request_total', '')} 0`,
    `${line('commit_request_total', ',response_type="failure"')} 1`,
    `${line('commit_request_total', ',response_type="success"')} 1`,
    `${line('git_request_total', ',request_type="fetch"')} 2`,
    `${line('git_request_total', ',request_type="push"')} 2`,
    `${line('git_request_duration_seconds_count', ',request_type="push"')} 2`,
    `${line('commit_request_duration_seconds_count', ',response_type="success"')} 1`,
  ]) {
    assert.ok(metrics.includes(`${expected}\n`), `${expected} in\n${metrics}`);
  }

  const running = assert.rejects(server.commitHydratedManifests(requestFor({ repo, drySha: 'dry-2' })), {
    code: 'ABORTED',
  });
  await Promise.all([server.close(), server.close(), running]);
  await assert.rejects(server.commitHydratedManifests(requestFor({ repo })), { code: 'UNAVAILABLE' });
  assert.deepEqual(clones(), []);
});
