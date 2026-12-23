/** Where our client differs from the original on purpose. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Case, type Outcome, runOurs } from './support/compare.ts';
import { answers } from './support/world.ts';

const run = (text: string, more: Partial<Case> = {}): Promise<Outcome> =>
  runOurs({ args: text.split(' '), answers, ...more });

describe('secrets', () => {
  it('are not part of the help', async () => {
    const env = { ARGOCD_AUTH_TOKEN: 'hidden-token', ARGOCD_OPTS: "--header 'x: hidden-header'" };
    const { status, stdout } = await run('app list --help', { env });
    assert.equal(status, 0);
    assert.doesNotMatch(stdout, /hidden/);
  });

  it('are not part of the messages about a wrong header', async () => {
    const { stderr } = await run('app list', {
      args: ['app', 'list', '--header', 'Authorization hidden-token'],
    });
    assert.match(stderr, /additional headers must be colon\(:\)-separated: Authorization/);
    assert.doesNotMatch(stderr, /hidden/);
  });

  it('are not logged', async () => {
    const { status, stdout, stderr } = await run('app list --loglevel debug --auth-token hidden-token');
    assert.equal(status, 0);
    assert.doesNotMatch(stdout + stderr, /hidden/);
  });
});

describe('plugins', () => {
  for (const name of ['../evil', 'a/b', 'a\\b'])
    it(`cannot be called ${name}`, async () => {
      const programs = {
        [`bin/argocd-${name}`]: '#!/bin/sh\necho started\n',
        evil: '#!/bin/sh\necho started\n',
      };
      const { status, stdout } = await run('', { args: [name], programs });
      assert.equal(status, 1);
      assert.match(stdout, /^Error: unknown command/);
    });
});

describe('broken input', () => {
  it('fails in app create', async () => {
    const files = { 'app.yaml': 'metadata: {name: [' };
    const { status, calls } = await run('app create -f app.yaml', { files });
    assert.equal(status, 20);
    assert.deepEqual(calls, []);
  });

  it('is an error for a project token that is none', async () => {
    const more = { 'ProjectService/CreateToken': { token: 'broken' } };
    const { status, stderr } = await run('proj role create-token default reader', {
      answers: { ...answers, ...more },
    });
    assert.equal(status, 20);
    assert.match(stderr, /"level":"fatal","msg":"received malformed token/);
  });
});

describe('admin repo generate-spec', () => {
  it('keeps the flags that the original drops', async () => {
    const { status, stdout } = await run(
      'admin repo generate-spec https://git.example.com/apps.git --proxy http://proxy.example.com --no-proxy example.org --force-http-basic-auth',
      { config: null },
    );
    assert.equal(status, 0);
    assert.match(stdout, /^ {2}forceHttpBasicAuth: "true"$/m);
    assert.match(stdout, /^ {2}noProxy: example\.org$/m);
    assert.match(stdout, /^ {2}proxy: http:\/\/proxy\.example\.com$/m);
  });
});
