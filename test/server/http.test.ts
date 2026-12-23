/** Everything of the HTTP server that is not an API call, compared with the original. */
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { temporaryDirectory } from '../git/support.ts';
import { type Answer, compareScene, type Scene, type Step } from './scene.ts';

const UI = join(import.meta.dirname, '..', 'fixtures', 'server', 'ui');
const PAGE = { accept: 'text/html,application/xhtml+xml' };

/** Files that an administrator has added to the user interface. */
function moreFiles(): string {
  const directory = temporaryDirectory();
  mkdirSync(join(directory, 'sub'));
  for (const [name, text] of Object.entries({
    'extra.txt': 'extra\n',
    'style.css': 'body {}\n',
    'sub/image.png': 'png',
    'sub/page.html': '<p>page</p>\n',
    'space in name.txt': 'space\n',
    'empty.txt': '',
  })) {
    writeFileSync(join(directory, name), text);
    utimesSync(join(directory, name), 1_700_000_000, 1_700_000_000);
  }
  symlinkSync('/etc/passwd', join(directory, 'link.txt'));
  return directory;
}

/**
 * The page has the time of its build in the original, and can be asked for in parts. A missing script loses its header
 * against caches there.
 */
const comparable = (answer: Answer, { path = '' }: Step): Answer => {
  const headers = { ...answer.headers };
  if (!/extra|style|image/.test(path)) {
    delete headers['last-modified'];
    delete headers['accept-ranges'];
  }
  if (answer.status === 404) delete headers['cache-control'];
  return { ...answer, headers };
};

function compareFiles(t: TestContext, name: string, scene: Scene): Promise<void> {
  const directory = moreFiles();
  return compareScene(
    t,
    name,
    {
      hasUi: true,
      places: { '<static>': directory },
      ...scene,
      flags: ['--staticassets', '<static>', ...(scene.flags ?? [])],
      options: { uiAssets: UI, staticAssets: directory, ...scene.options },
    },
    comparable,
  );
}

test('files of the user interface', async (t) => {
  await compareFiles(t, 'files', {
    steps: [
      { path: '/', headers: PAGE },
      { path: '/applications', headers: PAGE },
      { path: '/applications/argocd/guestbook?view=tree', headers: PAGE },
      { path: '/applications', headers: { accept: 'text/html;q=0.9' } },
      { path: '/applications', headers: { accept: 'image/png,html' } },
      { path: '/applications', headers: { accept: 'application/json' } },
      { path: '/applications' },
      { path: '/applications', method: 'HEAD', headers: PAGE },
      { path: '/applications', method: 'POST', headers: PAGE },
      { path: '/applications', method: 'OPTIONS', headers: PAGE },
      { path: '/main.0123456789abcdef0123.js' },
      { path: '/main.0123456789abcdef0123.js', headers: PAGE },
      { path: '/main.99999999999999999999.js' },
      { path: '/main.99999999999999999999.js', headers: PAGE },
      { path: '/main.js' },
      { path: '/data.json' },
      { path: '/data.json', headers: { 'accept-encoding': 'gzip' } },
      { path: '/extra.txt' },
      { path: '/extra.txt', method: 'HEAD' },
      { path: '/extra.txt', headers: PAGE },
      { path: '/extra.txt?x=1#y' },
      { path: '/style.css' },
      { path: '/sub/image.png' },
      { path: '/sub', headers: PAGE },
      { path: '/sub/', headers: PAGE },
      { path: '/space%20in%20name.txt' },
      { path: '/empty.txt' },
      { path: '/missing.txt' },
      { path: '/extra.txt', headers: { range: 'bytes=1-3' } },
      { path: '/extra.txt', headers: { range: 'bytes=2-' } },
      { path: '/extra.txt', headers: { range: 'bytes=-2' } },
      { path: '/extra.txt', headers: { range: 'bytes=99-' } },
      { path: '/extra.txt', headers: { 'if-modified-since': 'Tue, 14 Nov 2023 22:13:20 GMT' } },
      { path: '/extra.txt', headers: { 'if-modified-since': 'Tue, 14 Nov 2023 22:13:19 GMT' } },
      { path: '/extra.txt', headers: { 'if-modified-since': 'nonsense' } },
      { path: '/%2e%2e/%2e%2e/etc/passwd' },
      { path: '/..%2f..%2fetc%2fpasswd' },
      { path: '/sub%2fimage.png' },
    ],
  });
});

test('other base paths', async (t) => {
  const steps: Step[] = [
    { path: '/', headers: PAGE },
    { path: '/argo', headers: PAGE },
    { path: '/argo/', headers: PAGE },
    { path: '/argo/applications', headers: PAGE },
    { path: '/argo/data.json' },
    { path: '/data.json' },
    { path: '/argocd/data.json' },
    { path: '/argo/api/v1/session/userinfo' },
    { path: '/api/v1/session/userinfo' },
    { path: '/argo/healthz' },
    { path: '/healthz' },
    { path: '/argo/auth/logout', headers: { cookie: 'argocd.token=x' } },
    { path: '/argo//data.json' },
    { path: '//argo/data.json' },
  ];
  await compareFiles(t, 'base-href', {
    flags: ['--basehref', '/argo'],
    options: { baseHref: '/argo' },
    steps,
  });
  await compareFiles(t, 'root-path', {
    flags: ['--rootpath', '/argo'],
    options: { rootPath: '/argo' },
    steps,
  });
});

test('paths that are not files', async (t) => {
  const post = (contentType: string | undefined, method = 'POST'): Step => ({
    method,
    path: '/api/v1/session',
    body: '{}',
    headers: { ...(contentType !== undefined && { 'content-type': contentType }) },
  });
  await compareFiles(t, 'routes', {
    config: { 'statusbadge.enabled': 'true' },
    steps: [
      { path: '/healthz' },
      { path: '/healthz?full=true' },
      { path: '/healthz', method: 'POST' },
      { path: '/healthz/' },
      { path: '/extensions.js' },
      { path: '/api/v1/session/userinfo' },
      { path: '/api/version', method: 'HEAD' },
      { path: '/api/version', method: 'POST', body: '{}' },
      { path: '/api/version/' },
      { path: '/api//version' },
      { path: '/api/' },
      { path: '/api' },
      { path: '/api/v1/unknown' },
      { path: '/api/v1/unknown', as: 'admin:login' },
      { path: '/api/v1/projects/', as: 'admin:login' },
      { path: '/api/v1/projects/a%2Fb', as: 'admin:login' },
      { path: '/api/v1/projects/%2e%2e', as: 'admin:login' },
      { path: '/api/v1/projects?unknown=1', as: 'admin:login' },
      { path: '/api/v1/projects', as: 'admin:login', method: 'PATCH', body: '{}' },
      { path: '/api/v1/projects', as: 'admin:login', method: 'OPTIONS' },
      { path: '/api/v1/projects', as: 'admin:login', method: 'POST', body: '{' },
      { path: '/api/v1/projects', as: 'admin:login', method: 'POST', body: '[]' },
      { path: '/api/v1/projects', as: 'admin:login', method: 'POST', body: '' },
      {
        path: '/api/v1/projects',
        as: 'admin:login',
        method: 'POST',
        headers: { 'x-http-method-override': 'GET' },
        body: '{}',
      },
      post('text/plain'),
      post('application/json; charset=utf-8'),
      post('APPLICATION/JSON'),
      post(''),
      post('application/x-www-form-urlencoded'),
      post('application/json', 'DELETE'),
      post('text/plain', 'DELETE'),
      { path: '/auth/login' },
      { path: '/auth/callback' },
      { path: '/auth/callback?code=1&state=2' },
      { path: '/api/dex/auth' },
      { path: '/auth/logout' },
      { path: '/auth/logout', headers: { cookie: 'argocd.token=x' } },
      { path: '/api/badge/' },
      { path: '/extensions/' },
      { path: '/metrics' },
      { path: '/swagger-ui/', headers: PAGE },
    ],
  });
});
