/** Which repositories and revisions an event stands for, compared with the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiUrlTest, isRevisionWanted, isTargetMoved, repositoryUrlTest } from '../../src/webhook/index.ts';
import { originalAnswers } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-application-server';

const PAGES = [
  'https://example.com/org/repo',
  'https://example.com/org/a..d',
  'https://an.example.com/org/repo',
  'https://example.com:443/org/repo',
  'https://user@example.com/org/repo',
  'https://example.com/org/repo%20',
  'https://example.com/org/a+b(c)[d]',
  'https://example.com/',
  'https://[::1]:8443/org/repo',
  'https://example.com/größe',
  'example.com/org/repo',
  '',
  '%%',
  'https://example.com:x/',
];
const REPOSITORIES = [
  'https://example.com/org/abcd',
  'https://an-example.com/org/repo',
  'https://example.com/org/repo',
  'https://example.com/org/repo-2',
  'https://example.com/org/repo.git',
  'git@example.com:org/repo',
  'user@example.com:org/repo',
  'ssh://git@example.com/org/repo',
  'ssh://git@example.com:22/org/repo',
  'ssh://git@ssh.example.com:443/org/repo',
  'ssh://git@altssh.example.com:443/org/repo',
  'ssh://git@unknown.example.com:443/org/repo',
  'ssh://user-name@example.com/org/repo',
  'ssh://-user-name@example.com/org/repo',
  'GIT@EXAMPLE.COM:22:ORG/REPO',
  'https://example.com/org/repo%20',
  'http://example.com/org/repo',
  'https://user@example.com/org/repo',
  'https://a$@example.com/org/repo',
  'https://example.com/org/a+b(c)[d]',
  'https://::1/org/repo',
  'https://example.com/gr%C3%B6%C3%9Fe',
  'https://example.com/',
  'https://example.com',
  'https://user@example.com:8443/',
  'example.com',
  '/org/repo',
  '',
];

test('URLs of repositories and APIs are recognized', () => {
  const inputs = PAGES.flatMap((URL) =>
    REPOSITORIES.flatMap((Text) => ['web', 'api'].map((Kind) => ({ URL, Text, Kind }))),
  );
  const answers = originalAnswers(
    'webhook/urls',
    inputs.map((p) => ({ op: 'urlRegex', p })),
    ORACLE,
  );
  for (const [index, { URL, Text, Kind }] of inputs.entries()) {
    const recognize = (): boolean => (Kind === 'web' ? repositoryUrlTest : apiUrlTest)(URL)(Text);
    const { result, error } = answers[index] ?? {};
    if (error !== undefined) assert.throws(recognize, { code: 'INVALID_ARGUMENT' }, URL);
    else assert.equal(recognize(), result, `${Kind} ${URL} ${Text}`);
  }
});

test('versions satisfy target revisions', () => {
  const revisions = ['1.2.3', 'v1.2.3', '1.2', '2.0.0-rc.1', 'main', 'HEAD', '', '1.*', '1.2.3+build'];
  const targets = [
    '1.2.3',
    'v1.2.3',
    '1.*',
    '^1.0',
    '~1.2.0',
    '>=1 <2',
    '*',
    '>0.0.0-0',
    'main',
    '',
    '||',
    'x',
  ];
  const inputs = revisions.flatMap((Revision) => targets.map((Target) => ({ Revision, Target })));
  const calls = inputs.map((p) => ({ op: 'compareRevisions', p }));
  for (const [index, { result }] of originalAnswers('webhook/revisions', calls, ORACLE).entries()) {
    const { Revision = '', Target = '' } = inputs[index] ?? {};
    assert.equal(isRevisionWanted(Revision, Target), result, `${Revision} for ${Target}`);
  }
});

test('a push moves a target revision', () => {
  const table: [target: string, revision: string, touchedHead: boolean, isMoved: boolean][] = [
    ['', 'master', true, true],
    ['', 'master', false, false],
    ['dev', 'master', true, false],
    ['dev', 'dev', false, true],
    ['refs/heads/dev', 'master', true, false],
    ['refs/heads/dev', 'dev', false, true],
    ['refs/tags/dev', 'dev', false, true],
    ['env/test', 'env/test', false, true],
    ['refs/heads/env/test', 'env/test', false, true],
    ['refs/tags/env/test', 'env/test', false, true],
    ['three/part/rev', 'rev', false, false],
    ['1.*', '1.1.0', false, true],
    ['refs/tags/1.*', '1.1.0', false, true],
    ['1.*', '2.0.0', false, false],
    ['1.*', 'dev', false, false],
  ];
  for (const [target, revision, touchedHead, isMoved] of table)
    assert.equal(isTargetMoved(target, { revision, touchedHead }), isMoved, `${target} ${revision}`);
});
