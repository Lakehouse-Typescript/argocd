import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorMessage } from '../../src/errors.ts';
import {
  assertSafeRevision,
  isCommitSha,
  isShortRef,
  isTruncatedCommitSha,
  isVersionConstraint,
  maxVersion,
} from '../../src/git/revision.ts';
import {
  domainFromBaseUrl,
  extractOrgFromRepoUrl,
  HTTP_PROXY_SCHEMES,
  isHttpsUrl,
  isHttpUrl,
  isSshUrl,
  normalizeGitUrl,
  normalizeGitUrlAllowInvalid,
  sameUrl,
  sanitizeRepoUrl,
  sshUserOf,
  validateProxyUrl,
} from '../../src/git/url.ts';
import type { JsonObject } from '../../src/json/index.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-repo';

const thrown = (run: () => unknown): string => {
  try {
    run();
    return '<nil>';
  } catch (error) {
    return errorMessage(error);
  }
};

const URLS = [
  '',
  ' ',
  '://not a url',
  'git://github.com/argoproj/test.git',
  'git@GITHUB.com:argoproj/test.git',
  'git@github.com:test',
  'git@github.com:test.git',
  'https://github.com/argoproj/test',
  'https://github.com/argoproj/test.git',
  'https://github.com/argoproj/test.git.git',
  'https://github.com/argoproj/test.git/',
  'ssh://git@GITHUB.com:argoproj/test',
  'ssh://git@GITHUB.com:argoproj/test.git',
  'ssh://git@github.com:test.git',
  'ssh://git@github.com:2222/argoproj/test.git',
  'ssh://git@github.com/argoproj/test.git',
  'ssh://john@john-server.org:29418/project',
  'john@john-server.org:29418/project',
  'john@doe.org@john-server.org:29418/project',
  'ssh://john@doe.org@john-server.org:29418/project',
  'john@doe.org@john-server.org:project',
  ' https://github.com/argoproj/test ',
  '\thttps://github.com/argoproj/test\n',
  'https://github.com:4443/TEST.git',
  'https://1234.visualstudio.com/myproj/_git/myrepo',
  'https://dev.azure.com/1234/myproj/_git/myrepo',
  'https://user:p@ss@github.com/argoproj/argo-cd.git',
  'https://token@github.com/org/repo',
  'https://github.com/org/repo%20name',
  'https://github.com/org/re po',
  'https://github.com/org?x=1#frag',
  'https://github.com',
  'https://github.com/',
  'https://github.com/org',
  'http://github.example.com/org/repo',
  'file:///srv/git/repo',
  '/srv/git/repo.git',
  'srv/git/repo.git',
  'ghcr.io/example/charts',
  'oci://ghcr.io/example/charts',
  'localhost:5000/example/charts',
  'ssh://git@[::1]:2222/org/repo',
  'https://[::1]:8443/org/repo.git',
  'git@ssh.dev.azure.com:v3/org/project/repo',
  'https://example.com/a/b/../c.git',
  'HTTPS://Example.com/A/B.git',
  'http://proxy:3128',
  'https://user:secret@proxy.example.com:3128',
  'socks5://127.0.0.1:1080',
  'socks5h://[::1]:1080',
  'socks5h://[::1%25eth0]:1080',
  'socks4://127.0.0.1:1080',
  'socks5://;touch x;:1080',
  'socks5://$(id):1080',
  'socks5://host',
  'socks5://:1080',
  'socks5://host:0',
  'socks5://host:65536',
  'socks5://host:99999999999999999999',
];

const randomUrls = (count: number): string[] => {
  const random = new Random(SEED);
  const parts = [
    'ssh://',
    'https://',
    'git@',
    'host',
    'HOST.com',
    ':',
    '/',
    '22',
    'org',
    'repo',
    '.git',
    '@',
    '%20',
    '[::1]',
  ];
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + random.int(8) }, () => random.pick(parts)).join(''),
  );
};

test('URLs are read like in the original', () => {
  const urls = [...URLS, ...randomUrls(400)];
  const answers = originalAnswers(
    'git/url',
    urls.map((p) => ({ op: 'git.url', p })),
    ORACLE,
  );
  for (const [index, url] of urls.entries()) {
    const expected = answers[index]?.result as JsonObject;
    const orgError = thrown(() => extractOrgFromRepoUrl(url));
    const actual = {
      normalized: normalizeGitUrl(url),
      allowInvalid: normalizeGitUrlAllowInvalid(url),
      ssh: isSshUrl(url),
      user: sshUserOf(url) ?? '',
      https: isHttpsUrl(url),
      http: isHttpUrl(url),
      sanitized: sanitizeRepoUrl(url),
      org: orgError === '<nil>' ? extractOrgFromRepoUrl(url) : '',
      orgError,
      proxyOk: thrown(() => validateProxyUrl(url, HTTP_PROXY_SCHEMES)) === '<nil>',
    };
    const { hostPort: _hostPort, helmOci: _helmOci, proxyError, ...rest } = expected;
    assert.deepEqual(actual, { ...rest, proxyOk: proxyError === '<nil>' }, JSON.stringify(url));
  }
});

test('proxy URLs are rejected with the messages of the original', () => {
  const answers = originalAnswers(
    'git/proxy-url',
    URLS.map((p) => ({ op: 'git.url', p })),
    ORACLE,
  );
  for (const [index, url] of URLS.entries()) {
    const expected = String((answers[index]?.result as JsonObject | undefined)?.['proxyError']);
    const actual = thrown(() => validateProxyUrl(url, HTTP_PROXY_SCHEMES));
    // The original prints the whole URL when it cannot be parsed, with its password.
    if (expected.startsWith('invalid proxy URL')) assert.match(actual, /^invalid proxy URL/);
    else assert.equal(actual, expected, url);
  }
});

test('sameUrl accepts all spellings of a repository URL', () => {
  const pairs: [string, string, boolean][] = [
    ['git@GITHUB.com:argoproj/test', 'git@github.com:argoproj/test.git', true],
    ['https://GITHUB.com/argoproj/test', 'https://github.com/argoproj/test.git', true],
    ['ssh://git@GITHUB.com/argoproj/test', 'git@github.com:argoproj/test.git', true],
    ['https://github.com:4443/TEST.git', 'https://github.com:4443/TEST', true],
    ['https://github.com/argoproj/test', 'https://github.com/argoproj/other', false],
    ['', '', false],
    ['://broken', '://broken', true],
  ];
  for (const [left, right, expected] of pairs)
    assert.equal(sameUrl(left, right), expected, `${left} ${right}`);
});

test('domainFromBaseUrl finds the host of a GitHub Enterprise URL', () => {
  const hosts = {
    '': 'github.com',
    'https://github.example.com/api/v3': 'github.example.com',
    'https://github.example.com:8443/api/v3': 'github.example.com',
    'github.example.com': 'github.example.com',
    'git@github.example.com:org/repo': 'github.example.com',
  };
  for (const [url, host] of Object.entries(hosts)) assert.equal(domainFromBaseUrl(url), host);
});

const SHA = '9d921f65f3c5373b682e2eb4b37afba6592e8f8b';
const REVISIONS = [
  SHA,
  SHA.toUpperCase(),
  `g${SHA.slice(1)}`,
  `${SHA}\n`,
  'master',
  'HEAD',
  '9d921f6',
  '9d921f',
  'refs/heads/main',
  'refs/tags/v1',
  'refs/remotes/origin/main',
  'refs/pull/1/head',
  'heads/main',
  'v1.0.0',
  '',
];

test('revisions are classified like in the original', () => {
  const answers = originalAnswers(
    'git/revision',
    REVISIONS.map((p) => ({ op: 'git.revision', p })),
    ORACLE,
  );
  for (const [index, revision] of REVISIONS.entries()) {
    const actual = {
      sha: isCommitSha(revision),
      truncated: isTruncatedCommitSha(revision),
      short: isShortRef(revision),
    };
    assert.deepEqual(actual, answers[index]?.result, JSON.stringify(revision));
  }
});

test('revisions that git could take for options are rejected', () => {
  for (const revision of ['--upload-pack=touch x', '-x', 'a b', 'a\nb', 'a\0b']) {
    assert.throws(() => assertSafeRevision(revision), { code: 'INVALID_ARGUMENT' });
  }
  for (const revision of ['main', 'v1.0.0', 'feature/x', 'refs/heads/main', '']) assertSafeRevision(revision);
});

const TAGS = ['0.7.1', '0.5.4', '0.5.3', '0.7.2', '0.5.2', '0.5.1', '0.5.0', '2024.03-LTS-RC19'];
const PREFIXED = ['prod/v1.0.0', 'prod/v1.0.1', 'prod/v1.1.0', 'staging/v1.0.0', 'staging/v2.0.0', 'v3.0.0'];
const TIMESTAMPS = ['prod/20260309-192056-549', 'prod/20260309-193104-150', 'prod/1.0.0', 'prod/latest'];
const NESTED = ['foo/bar/v1.0.0', 'foo/bar/v1.0.1', 'foo/baz/v1.0.0', 'prod/1.0', 'prod/1.0.0', 'prod/1.0.1'];
const CONSTRAINTS = [
  '0.5.3',
  '2024.03-LTS-RC19',
  '99.99',
  '> 0.5.3',
  '= 0.5.3',
  '> 0.0.0',
  '>0.5.0,<0.7.0',
  '0.7.*',
  '*',
  '*-0',
  'v1.0.*',
  'v1.*',
  'v1.x.x',
  'v1.0.x',
  '1.0',
  '> v1.0.0',
  '>= v1.0.0 < v1.1.0',
  'v3.*',
  'v1.0.0',
  'main',
  'latest',
  '',
  '>',
  '~1.0 || ^2',
];

test('the highest matching version is found like in the original', () => {
  const cases = [TAGS, PREFIXED, TIMESTAMPS, NESTED, []].flatMap((Tags) =>
    ['', 'prod/', 'staging/', 'dev/', 'foo/bar/'].flatMap((Prefix) =>
      CONSTRAINTS.map((Revision) => ({ Revision, Prefix, Tags })),
    ),
  );
  const answers = originalAnswers(
    'git/versions',
    cases.map((p) => ({ op: 'versions.max', p })),
    ORACLE,
  );
  for (const [index, { Revision, Prefix, Tags }] of cases.entries()) {
    const expected = answers[index];
    const error = thrown(() => maxVersion(Revision, Tags, Prefix));
    const label = `${Revision} ${Prefix} ${Tags}`;
    assert.equal(error, expected?.error ?? '<nil>', label);
    if (error === '<nil>') assert.equal(maxVersion(Revision, Tags, Prefix), expected?.result, label);
  }
  const constraints = originalAnswers(
    'git/constraints',
    CONSTRAINTS.map((p) => ({ op: 'versions.isConstraint', p })),
    ORACLE,
  );
  for (const [index, revision] of CONSTRAINTS.entries()) {
    assert.equal(isVersionConstraint(revision), constraints[index]?.result, revision);
  }
});
