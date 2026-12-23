import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matchRoute, pathOf, type Route, returnPath } from '../../src/ui/lib/routes.ts';

describe('routes', () => {
  const routes: [path: string, route: Route][] = [
    ['', { view: 'applications' }],
    ['applications', { view: 'applications' }],
    ['applications/guestbook', { view: 'application', namespace: undefined, name: 'guestbook' }],
    ['applications/team-a/guestbook', { view: 'application', namespace: 'team-a', name: 'guestbook' }],
    ['applicationsets/regions', { view: 'application-set', namespace: undefined, name: 'regions' }],
    ['settings', { view: 'settings', section: undefined, item: undefined }],
    ['settings/projects/default', { view: 'settings', section: 'projects', item: 'default' }],
    [
      'settings/clusters/https%3A%2F%2Fkubernetes.default.svc',
      { view: 'settings', section: 'clusters', item: 'https://kubernetes.default.svc' },
    ],
    ['user-info', { view: 'user' }],
    ['login', { view: 'login' }],
    ['resources', { view: 'resources' }],
  ];
  for (const [path, route] of routes)
    it(`finds the view for "${path}" and back`, () => {
      assert.deepEqual(matchRoute(path), route);
      if (path !== '') assert.equal(pathOf(route), path);
    });

  it('knows nothing else', () => {
    for (const path of ['nothing', 'applications/a/b/c', 'settings/other', 'login/more', 'applications/%zz'])
      assert.equal(matchRoute(path).view, 'not-found', path);
  });
});

describe('returnPath', () => {
  const back = (url: string | null): string => returnPath(url, 'https://cd.example.com', '/argo/');

  it('leads back to where the person came from', () => {
    assert.equal(
      back('https://cd.example.com/argo/applications/guestbook?view=list'),
      'applications/guestbook?view=list',
    );
    assert.equal(back('/argo/settings/projects'), 'settings/projects');
    assert.equal(back('settings'), 'settings');
  });

  it('never leaves the program', () => {
    for (const url of [
      null,
      '',
      'https://evil.example.com/argo/applications',
      '//evil.example.com/argo/',
      '/other/path',
      'javascript:alert(1)',
      'https://cd.example.com:444/argo/settings',
      '/argo/login?return_url=x',
    ])
      assert.equal(back(url), 'applications', String(url));
  });
});
