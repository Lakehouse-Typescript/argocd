/** Sends the same random requests to our commit service and to the original, and compares the repositories. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapConcurrent } from '../../src/async.ts';
import type { CommitHydratedManifestsRequest, PathDetails } from '../../src/commit/types.ts';
import { errorMessage } from '../../src/errors.ts';
import { COMMIT_MESSAGE_TEMPLATE, README_TEMPLATE } from '../../src/settings/hydrator-templates.ts';
import { Random, SEED } from '../support/conformance.ts';
import { type CommitSpec, importStream, REPO_URL, Remote, type TreeEntry } from './remote.ts';
import { askOriginal } from './support.ts';

/** Sequences of requests, each with its own repository. Set `CASES` for longer runs. */
const COUNT = Number(process.env.CASES ?? 40);

const MANIFESTS = [
  '{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"a"},"data":{"x":"1"}}',
  '{"apiVersion":"v1","kind":"Service","metadata":{"name":"guestbook-ui"},"spec":{"ports":[{"port":80}]}}',
  '{"kind":"Secret","data":{"multi":"a\\nb\\n","empty":""}}',
];
const FIRST_AS_YAML = 'apiVersion: v1\ndata:\n  x: "1"\nkind: ConfigMap\nmetadata:\n  name: a\n';
const BRANCHES = ['main', 'env/dev', 'env/dev-next', 'env/prod', 'new'];
const PATHS = ['app', 'app', 'guestbook/dev', 'deep/er/path', '.', ''];
const UNUSUAL_PATHS = [
  '../x',
  '/abs',
  'a/../b',
  'app/',
  './app',
  'link',
  'out',
  'file',
  'file/x',
  'ünï cødé',
  'a b',
];
const NOTES = [
  '{"drySha":"dry-1"}',
  '{"drySha":"dry-2"}',
  '{}',
  'no json',
  '{"drySha":',
  'null',
  '[]',
  '5',
  '{"drySha":5}',
  '',
];

function randomFiles(random: Random): Record<string, TreeEntry> {
  const candidates: [string, TreeEntry][] = [
    ['README.md', 'readme of the repository\n'],
    ['app/manifest.yaml', FIRST_AS_YAML],
    ['app/other.yaml', 'kind: Old\n'],
    ['manifest.yaml', FIRST_AS_YAML],
    ['file', 'a file\n'],
    ['link', { link: 'guestbook' }],
    ['out', { link: '../..' }],
    ['hydrator.metadata', '{}\n'],
    ['.gitignore', random.pick(['app/\n', 'manifest.yaml\n', '*.md\n'])],
    ['.gitattributes', '*.yaml text eol=crlf\n'],
    ['guestbook/dev/manifest.yaml', { link: random.pick(['../../shared.yaml', 'nothing', '/etc/passwd']) }],
  ];
  const chosen = candidates.filter(([name]) => random.chance(name.startsWith('.git') ? 0.08 : 0.25));
  return Object.fromEntries([['first', 'x\n'], ...chosen]);
}

const randomCommits = (random: Random): CommitSpec[] =>
  ['main', 'env/dev', 'env/dev-next']
    .filter((branch) => branch === 'main' || random.chance(0.5))
    .map((branch) => ({
      branch,
      files: randomFiles(random),
      ...(random.chance(0.25) ? { note: random.pick(NOTES) } : {}),
    }));

function randomPath(random: Random): PathDetails {
  const manifests = Array.from({ length: random.int(3) }, () => ({ manifestJSON: random.pick(MANIFESTS) }));
  if (random.chance(0.03)) manifests.push({ manifestJSON: random.pick(['', '{', '{}', 'null']) });
  return {
    path: random.pick(random.chance(0.15) ? UNUSUAL_PATHS : PATHS),
    manifests,
    ...(random.chance(0.7) ? { commands: ['helm template . --name-template app'] } : {}),
  };
}

function randomRequest(random: Random): CommitHydratedManifestsRequest {
  const either = (usual: string, ...others: string[]): string =>
    random.chance(0.85) ? usual : random.pick(others);
  return {
    repo: { repo: either(REPO_URL, REPO_URL, '') },
    syncBranch: either('env/dev', ...BRANCHES, ''),
    targetBranch: either(random.pick(['env/dev', 'env/dev-next']), ...BRANCHES, ''),
    drySha: either(random.pick(['dry-1', 'dry-2', 'dry-3']), ''),
    commitMessage: either(
      'dry-1: change\n\nbody\n',
      '',
      '# comment',
      '  spaces  \n\n\n\nmore  ',
      '--amend',
      COMMIT_MESSAGE_TEMPLATE,
    ),
    paths: Array.from({ length: random.int(4) }, () => randomPath(random)),
    ...(random.chance(0.6)
      ? {
          dryCommitMetadata: {
            author: 'Test <test@example.com>',
            date: '2025-06-01T12:34:56Z',
            message: 'subject\n\nbody\nArgocd-reference-commit-sha: abcdef0\n',
          },
        }
      : {}),
    ...(random.chance(0.4) ? { authorName: random.pick(['Bot', 'Bot <x>', '']) } : {}),
    ...(random.chance(0.4) ? { authorEmail: random.pick(['bot@example.com', '']) } : {}),
    readmeMessage: either(README_TEMPLATE, '', '{{ .Nothing }}', '{{ .RepoURL ', '{{ .Commands }}'),
  };
}

/** Texts of `git` contain the names of temporary directories. */
const withoutPaths = (text: string): string => text.replace(/\/tmp\/[^\s'"`:]+/g, '<path>');

async function send(stream: string, requests: readonly CommitHydratedManifestsRequest[]): Promise<unknown[]> {
  const remote = new Remote(stream);
  const service = remote.service();
  const results: unknown[] = [];
  for (const request of requests) {
    const outcome = await service.commitHydratedManifests(request).then(
      ({ hydratedSha = '' }) => ({ hydratedSha }),
      (error: unknown) => ({ hydratedSha: '', error: withoutPaths(errorMessage(error)) }),
    );
    results.push({ ...outcome, refs: remote.refs() });
  }
  return results;
}

test('leaves the same commits and notes as the original', async () => {
  const random = new Random(SEED);
  const cases = Array.from({ length: COUNT }, () => ({
    stream: importStream(randomCommits(random)),
    requests: Array.from({ length: 1 + random.int(4) }, () => randomRequest(random)),
  }));
  const answers = askOriginal('commit/requests', 'commits', cases);
  await mapConcurrent(cases, 4, async ({ stream, requests }, index) => {
    assert.deepEqual({ result: await send(stream, requests) }, answers[index], JSON.stringify(requests));
  });
});
