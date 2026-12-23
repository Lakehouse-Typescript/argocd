/** The parts of the server as `ApiServer` gets them: webhooks that reach applications, and what can be turned off. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { applicationParts } from '../../../src/server/parts.ts';
import { application, project } from './objects.ts';
import { type Step, send } from './programs.ts';
import { compareApplications, startScene } from './scene.ts';

const push = JSON.stringify({
  ref: 'refs/heads/main',
  before: '1'.repeat(40),
  after: '2'.repeat(40),
  repository: { html_url: 'https://github.com/example/guestbook', default_branch: 'main' },
  commits: [{ added: [], removed: [], modified: ['guestbook/service.yaml'] }],
});

const webhook = (body: string, headers: Record<string, string>): Step => ({
  method: 'POST',
  path: '/api/webhook',
  body,
  headers,
});

test('webhooks refresh the applications that they concern', async (t) => {
  const signature = `sha256=${createHmac('sha256', 'secret').update(push).digest('hex')}`;
  const github = { 'X-GitHub-Event': 'push', 'X-GitHub-Delivery': '1' };
  const from = (repoURL: string, more: object = {}): object => ({
    spec: { source: { repoURL, path: 'guestbook', targetRevision: 'HEAD', ...more } },
  });
  await compareApplications(t, 'webhooks', {
    secret: { 'webhook.github.secret': 'secret' },
    objects: [
      project('default'),
      application('concerned', from('https://github.com/example/guestbook')),
      application('other-repository', from('https://github.com/example/other')),
      application('other-branch', from('https://github.com/example/guestbook', { targetRevision: 'old' })),
    ],
    steps: [
      { path: '/api/webhook' },
      webhook(push, {}),
      webhook(push, github),
      webhook(push, { ...github, 'X-Hub-Signature-256': 'sha256=00' }),
      webhook('{', { ...github, 'X-Hub-Signature-256': signature }),
      webhook(push, { ...github, 'X-Hub-Signature-256': signature }),
      { as: 'admin:login', path: '/api/v1/applications?fields=items.metadata.name' },
    ],
  });
});

test('extensions have to be turned on', async (t) => {
  const { url } = await startScene(t, { steps: [], options: { parts: applicationParts({ env: {} }) } });
  const { status, body } = await send(url, { cookie: 'admin:login', path: '/extensions/single/' });
  // Like any other path that nobody knows.
  assert.deepEqual([status, body.toString()], [404, '404 page not found\n']);
});
