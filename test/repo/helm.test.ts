/** Names, credentials and protection for Helm and Kustomize; from util/helm and util/kustomize of the original. */
import { deepEqual, equal, match, rejects, throws } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RepoCreds, Repository } from '../../src/api/types.ts';
import { dependencyRepositories } from '../../src/repo/helm-chart.ts';
import { escapeSetValue, validateReleaseName } from '../../src/repo/helm-command.ts';
import { dockerLogin } from '../../src/repo/helm-creds.ts';
import { parseChallenge } from '../../src/repo/oci-registry.ts';
import { withToolWrappers } from '../../src/repo/tools.ts';
import { temporaryDirectory } from '../git/support.ts';

test('names of releases', () => {
  const valid = ['a', 'my-release', 'my.release', 'my-release.v2', 'release0', '0release', 'a'.repeat(53)];
  for (const name of valid) validateReleaseName(name);
  const invalid = [
    ...['', 'a'.repeat(54), 'UPPER', 'has_underscore', '-leading-hyphen', 'trailing-hyphen-', 'has space'],
    ...[
      'has/slash',
      '{{ env "REDIS_PASSWORD" }}',
      '{{ printf "%x" (env "REDIS_PASSWORD") }}',
      '{{',
      'a{{b}}c',
    ],
    'name\n',
  ];
  for (const name of invalid) throws(() => validateReleaseName(name), { code: 'INVALID_ARGUMENT' }, name);
});

test('commas in parameters', () => {
  const cases = [
    ['val', 'val'],
    ['not, clean', 'not\\, clean'],
    ['a\\,b,c', 'a\\,b\\,c'],
    ['{a,b,c}', '{a,b,c}'],
    ['bar', 'bar'],
    [',', '\\,'],
  ] as const;
  for (const [value, expected] of cases) equal(escapeSetValue(value), expected);
});

/** The user names and settings for the dependencies of a chart. */
async function dependenciesOf(
  repository: string,
  repositories: Repository[],
  credentials: RepoCreds[] = [],
): Promise<Repository[]> {
  const chart = temporaryDirectory();
  const dependencies = [{ name: 'guestbook', version: '1.0.0', repository }];
  writeFileSync(
    join(chart, 'Chart.yaml'),
    JSON.stringify({ name: 'umbrella', version: '1.0.0', dependencies }),
  );
  return dependencyRepositories(chart, repositories, credentials);
}

test('credentials for dependencies', async () => {
  const login = { username: 'jane', password: 'secret' };
  const url = 'oci://example.com/myrepo';
  const cases: [Repository[], RepoCreds[]][] = [
    [[], [{ url: 'example.com', enableOCI: true, ...login }]],
    [[{ repo: 'example.com', enableOCI: true, ...login }], []],
    [[], [{ url: 'oci://example.com', type: 'oci', ...login }]],
    [[{ repo: 'oci://example.com', type: 'oci', ...login }], []],
    [[{ repo: 'oci://example.com/myrepo/other', type: 'oci', ...login }], []],
  ];
  for (const [repositories, credentials] of cases) {
    const [found, ...more] = await dependenciesOf(url, repositories, credentials);
    equal(more.length, 0);
    deepEqual([found?.repo, found?.username, found?.enableOCI], ['example.com/myrepo', 'jane', true]);
    const plain = <T extends object>(entry: T) => ({ ...entry, insecureOCIForceHttp: true });
    const [insecure] = await dependenciesOf(url, repositories.map(plain), credentials.map(plain));
    equal(insecure?.insecureOCIForceHttp, true);
  }

  const known = { name: 'custom-repo', repo: 'https://example.com', ...login };
  deepEqual(await dependenciesOf('@custom-repo', [known]), [known]);
  deepEqual(await dependenciesOf('alias:custom-repo', [known]), [known]);
  deepEqual(await dependenciesOf('https://example.com', [known]), [known]);
  // Helm loads these itself.
  deepEqual(await dependenciesOf('http://example.com', [known]), []);
  deepEqual(await dependenciesOf('file://../other', [known]), []);

  // Another host only starts with the same letters.
  for (const other of ['example.co', 'example.com/my', 'xample.com']) {
    const [found] = await dependenciesOf(
      'oci://example.com.evil.example/myrepo',
      [],
      [{ url: other, enableOCI: true, ...login }],
    );
    equal(found?.username, undefined, other);
  }
  const [evil] = await dependenciesOf('oci://example.com.evil.example/myrepo', [
    { repo: 'oci://example.com', type: 'oci', ...login },
  ]);
  equal(evil?.username, undefined);
  await rejects(dependencyRepositories('/nonexistent', [], []), /error reading helm chart from/);
});

test('logins of Docker', async () => {
  const directory = temporaryDirectory();
  const encode = (text: string): string => Buffer.from(text).toString('base64');
  const auths = {
    'https://registry.example.com': { auth: encode('foo:bar') },
    '127.0.0.1:5000': { auth: encode('jane:with:colon') },
    'https://index.docker.io/v1/': { auth: encode('hub:secret') },
    'broken.example.com': { auth: '' },
  };
  writeFileSync(join(directory, 'config.json'), JSON.stringify({ auths }));
  const env = { DOCKER_CONFIG: directory };
  deepEqual(await dockerLogin('registry.example.com', env), { username: 'foo', password: 'bar' });
  deepEqual(await dockerLogin('127.0.0.1:5000', env), { username: 'jane', password: 'with:colon' });
  deepEqual(await dockerLogin('registry-1.docker.io', env), { username: 'hub', password: 'secret' });
  for (const host of ['broken.example.com', 'example.com', '__proto__', '']) {
    equal(await dockerLogin(host, env), undefined);
  }
  equal(await dockerLogin('registry.example.com', { DOCKER_CONFIG: '/nonexistent' }), undefined);
  writeFileSync(join(directory, 'config.json'), 'no json');
  equal(await dockerLogin('registry.example.com', env), undefined);
});

test('challenges of registries', () => {
  const cases: [string, string, Record<string, string>][] = [
    ['', '', {}],
    ['Basic realm="a b"', 'basic', { realm: 'a b' }],
    [
      'Bearer realm="https://auth.example.com/token?a=b",service="registry.example.com",scope="repository:a:pull,push"',
      'bearer',
      {
        realm: 'https://auth.example.com/token?a=b',
        service: 'registry.example.com',
        scope: 'repository:a:pull,push',
      },
    ],
    ['BEARER  realm = plain , service="a\\"b"', 'bearer', { realm: 'plain', service: 'a"b' }],
    ['Bearer realm="unfinished', 'bearer', {}],
  ];
  for (const [header, scheme, parameters] of cases) {
    const challenge = parseChallenge(header);
    deepEqual([challenge.scheme, Object.fromEntries(challenge.parameters)], [scheme, parameters], header);
  }
});

/** Runs a wrapped tool. The real one is a script that prints its variables and arguments. */
async function runWrapped(name: 'git' | 'helm', args: string[], env: Record<string, string> = {}) {
  const tools = join(temporaryDirectory(), 'tools');
  mkdirSync(tools);
  const script = `#!/bin/sh\nfor a in "$@"; do printf '[%s]\\n' "$a"; done\necho "$HELM_CONFIG_HOME $HELM_DATA_HOME $HELM_PLUGINS" >&2\n`;
  writeFileSync(join(tools, name), script, { mode: 0o700 });
  return withToolWrappers({ PATH: `${tools}:/usr/bin:/bin` }, async (wrapped) => {
    const path = wrapped['PATH'] ?? '';
    equal(path.endsWith(`:${tools}:/usr/bin:/bin`), true);
    const { status, stdout, stderr } = spawnSync(name, args, {
      env: { ...env, PATH: path },
      encoding: 'utf8',
    });
    const seen = stdout.split('\n').filter(Boolean);
    return { status, args: seen.map((line) => line.slice(1, -1)), stderr: stderr.trim() };
  });
}

test('git of Kustomize cannot be given options', async () => {
  const url = 'https://example.com/repo';
  const accepted: [string[], string[]][] = [
    [
      ['fetch', '--depth=1', url, 'main'],
      ['fetch', '--depth=1', '--end-of-options', url, 'main'],
    ],
    [
      ['fetch', '--depth=1', url, '--upload-pack=touch /tmp/x'],
      ['fetch', '--depth=1', '--end-of-options', url, '--upload-pack=touch /tmp/x'],
    ],
    [
      ['checkout', 'FETCH_HEAD'],
      ['checkout', 'FETCH_HEAD'],
    ],
    [['init'], ['init']],
  ];
  for (const [args, expected] of accepted) {
    deepEqual((await runWrapped('git', args)).args, expected);
  }
  const refused = [
    ['fetch'],
    ['fetch', '--all'],
    ['fetch', '--depth=1', url],
    ['fetch', '--depth=2', url, 'main'],
    ['fetch', '--depth=1', '--tags', url, 'main'],
  ];
  for (const args of refused) {
    const result = await runWrapped('git', args);
    deepEqual([result.status, result.args], [1, []]);
    match(result.stderr, /unrecognized/);
  }
});

test('helm of Kustomize cannot be given plugins or options', async () => {
  const hostile = {
    HELM_CONFIG_HOME: '/attacker',
    HELM_DATA_HOME: '/attacker/.data',
    HELM_PLUGINS: '/attacker/plugins',
  };
  for (const env of [{}, hostile]) {
    const { args, stderr } = await runWrapped('helm', ['pull', '--repo', 'probe://chart'], env);
    deepEqual(args, ['pull', '--repo', 'probe://chart']);
    match(stderr, /^(\S+\/data) \1 \1\/plugins$/);
    equal(stderr.includes('attacker'), false);
  }
  const refused = [
    ['template', '--post-renderer=/bin/sh', '/tmp/chart', '--name-template', 'test'],
    ['template', '--post-renderer', '/bin/sh', '/tmp/chart'],
    ['template', '--post-renderer-args=-c id', '/tmp/chart'],
    ['template', '--post-renderer-args', '-c id', '/tmp/chart'],
    ['template', '-f', '/tmp/chart'],
    ['template', '--set=a=b', '/tmp/chart'],
    ['template', 'Upper', '/tmp/chart'],
    ['template', '{{ env "HOME" }}', '/tmp/chart'],
  ];
  for (const args of refused) {
    const result = await runWrapped('helm', args);
    deepEqual([result.status, result.args], [1, []], args.join(' '));
    match(result.stderr, /GHSA-43vj-mr2c-f2gw/);
  }
  for (const name of ['my-release.v2', '--generate-name']) {
    equal((await runWrapped('helm', ['template', name, '/tmp/chart'])).status, 0);
  }
});
