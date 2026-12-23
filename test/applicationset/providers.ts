/** What the scenarios about SCM providers and pull requests have in common. */
import type { KubernetesObject } from '../../src/kube/types.ts';
import type { Route } from './mock-server.ts';
import { appSet, generate, secret, template } from './scenarios.ts';
import type { WorldInput } from './world.ts';

/** An answer in JSON. */
export const json = (path: string, body: unknown, rest: Partial<Route> = {}): Route => ({
  path,
  body: JSON.stringify(body),
  ...rest,
});

export const API = '{{server}}';
export const TOKEN = secret('token', { token: 'guestbook-token', other: 'x' });
export const TOKEN_REF = { secretName: 'token', key: 'token' };
export const sha = (char: string): string => char.repeat(40);

export interface Setup {
  /** Fields of the generator next to the provider. */
  generator?: object;
  set?: object;
  objects?: KubernetesObject[];
  world?: Omit<Partial<WorldInput>, 'steps' | 'objects' | 'routes'>;
}

/** An ApplicationSet for one provider. */
export const scm = (
  provider: object,
  routes: Route[],
  { generator, set, objects, world }: Setup = {},
): WorldInput =>
  generate(
    appSet({
      generators: [{ scmProvider: { ...provider, ...generator } }],
      template: template('{{repository}}-{{branchNormalized}}', {
        source: { repoURL: '{{url}}', targetRevision: '{{branch}}', path: 'guestbook' },
      }),
      ...set,
    }),
    { ...world, routes, objects: [TOKEN, ...(objects ?? [])] },
  );

export const everyField = {
  goTemplate: true,
  template: template('{{.repository}}-{{.branchNormalized}}', {
    info: [{ name: 'id', value: '{{ .repository_id }} {{ .labels }} {{ .short_sha_7 }}' }],
  }),
};

/** The same cases for all providers that can filter. */
export const filterCases = (
  provider: (rest?: object) => object,
  routes: Route[],
): Record<string, WorldInput> =>
  Object.fromEntries(
    (
      [
        ['by repository', [{ repositoryMatch: 'guest' }]],
        ['by repository, anchored', [{ repositoryMatch: '^book$' }, { repositoryMatch: '^other' }]],
        ['by label', [{ labelMatch: '^web$' }]],
        ['by repository and label', [{ repositoryMatch: 'guest', labelMatch: 'none' }]],
        ['by branch', [{ branchMatch: 'main|dev' }]],
        ['by repository and by branch', [{ repositoryMatch: 'guest' }, { branchMatch: '^main' }]],
        ['by path', [{ pathsExist: ['deploy'] }]],
        ['by several paths', [{ pathsExist: ['deploy/', 'missing'] }, { pathsExist: ['deploy/app.yaml'] }]],
        ['by a missing path', [{ pathsDoNotExist: ['deploy'] }]],
        ['by an empty filter', [{}]],
        ['by an invalid expression', [{ repositoryMatch: '(' }]],
        ['by an invalid label expression', [{ labelMatch: '[' }]],
        ['by an invalid branch expression', [{ branchMatch: '(?<x' }]],
      ] as const
    ).map(([name, filters]) => [
      name,
      scm(provider({ allBranches: true }), routes, { generator: { filters } }),
    ]),
  );

export const prefixed = (prefix: string, cases: Record<string, WorldInput>): Record<string, WorldInput> =>
  Object.fromEntries(Object.entries(cases).map(([name, input]) => [`${prefix}: ${name}`, input]));

/** All requests for a list with links to the next page. */
export const linked = (path: string, pages: unknown[][], make: (page: number) => string): Route[] =>
  pages.map((items, index) =>
    json(index === 0 ? path : `${path}?${make(index + 1)}`, items, {
      headers:
        index + 1 < pages.length
          ? {
              Link: `<{{server}}${path}?${make(index + 2)}>; rel="next", <{{server}}${path}?${make(pages.length)}>; rel="last"`,
            }
          : { Link: `<{{server}}${path}?${make(1)}>; rel="first"` },
    }),
  );

/** For providers of which we send fewer requests than the original. */
export const FEWER_REQUESTS = { mayAskLess: true };

const location = (id: string, resourceName: string, routeTemplate: string): object => ({
  id,
  area: 'git',
  resourceName,
  routeTemplate,
  resourceVersion: 1,
  minVersion: '1.0',
  maxVersion: '7.2',
  releasedVersion: '7.1',
});

/** What the client of the original asks Azure DevOps before it does anything else. */
export const azureRoutes: Route[] = [
  json('/example/_apis/ResourceAreas', { count: 0, value: null }),
  json(
    '/example/_apis',
    {
      count: 5,
      value: [
        location('e81700f7-3be2-46de-8624-2eb35882fcaa', 'ResourceAreas', '_apis/{resource}/{areaId}'),
        location(
          '225f7195-f9c7-4d14-ab28-a83f7ff77e1f',
          'repositories',
          '{project}/_apis/{area}/{resource}/{repositoryId}',
        ),
        location(
          'd5b216de-d8d5-4d32-ae76-51df755b16d3',
          'branches',
          '{project}/_apis/{area}/repositories/{repositoryId}/stats/{resource}',
        ),
        location(
          'fb93c0db-47ed-4a31-8c20-47552878fb44',
          'items',
          '{project}/_apis/{area}/repositories/{repositoryId}/{resource}/{*path}',
        ),
        location(
          'a5d28130-9cd2-40fa-9f08-902e7daa9efb',
          'pullrequests',
          '{project}/_apis/{area}/{resource}/{pullRequestId}',
        ),
      ],
    },
    { method: 'OPTIONS' },
  ),
];
