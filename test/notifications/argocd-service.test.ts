/** The questions that conditions and templates lead to, as the repo server gets them. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Application, AppProject } from '../../src/api/types.ts';
import { ArgoError } from '../../src/errors.ts';
import { RepoServerQueries, type RepoServerQueriesOptions } from '../../src/notifications/argocd-service.ts';
import { guestbook } from './support.ts';

const app = guestbook as Application;

const signal = AbortSignal.timeout(5000);
const helmRepository = { repo: 'https://charts.example.com', type: 'helm', name: 'charts' };
const kustomizeOptions = { BuildOptions: '--enable-helm', BinaryPath: '', Versions: [] };
const helmOptions = { ValuesFileSchemes: ['https'] };

/** Answers with what is known and records the requests. */
function queries(more: Partial<RepoServerQueriesOptions> = {}): {
  service: RepoServerQueries;
  asked: unknown[];
} {
  const asked: unknown[] = [];
  const service = new RepoServerQueries({
    database: {
      getRepository: async (repo, project) => ({ repo, project, username: 'u' }),
      listHelmRepositories: async () => [helmRepository],
    },
    settings: { getKustomizeSettings: () => kustomizeOptions, getHelmSettings: () => helmOptions },
    repoServer: {
      async getRevisionMetadata(request) {
        asked.push(request);
        return { message: 'Fix it', author: 'A <a@example.com>', date: '2024-05-01T10:00:00Z' };
      },
      async getAppDetails(request) {
        asked.push(request);
        return { type: 'Helm', helm: { name: 'chart' } };
      },
    },
    async getProject(name) {
      asked.push(name);
      return { metadata: { name }, spec: {} } as AppProject;
    },
    ...more,
  });
  return { service, asked };
}

describe('questions about applications', () => {
  it('asks for a commit with the credentials of the project', async () => {
    const { service, asked } = queries();
    const url = 'https://example.com/x.git';
    assert.deepEqual(await service.getCommitMetadata(url, 'abc', 'team', signal), {
      message: 'Fix it',
      author: 'A <a@example.com>',
      date: new Date('2024-05-01T10:00:00Z'),
      tags: [],
    });
    assert.deepEqual(asked, [{ repo: { repo: url, project: 'team', username: 'u' }, revision: 'abc' }]);
  });

  it('asks for the first source of an application', async () => {
    const { service, asked } = queries();
    const parameters = [{ name: 'a', value: 'b' }];
    const source = { repoURL: 'https://example.com/x.git', path: 'chart', helm: { parameters } };
    const spec = {
      ...app.spec,
      project: 'team',
      sources: [source, { repoURL: 'https://example.com/y.git' }],
    };
    const details = await service.getAppDetails({ ...app, spec }, signal);
    assert.equal(details.type, 'Helm');
    assert.deepEqual(details.helm, { name: 'chart' });
    assert.deepEqual(details.helmParameterOverrides, parameters);
    assert.deepEqual(asked, [
      {
        appName: app.metadata.name,
        repo: { repo: source.repoURL, project: 'team', username: 'u' },
        source,
        repos: [helmRepository],
        kustomizeOptions,
        helmOptions,
      },
    ]);
  });

  it('knows an application without Helm settings', async () => {
    // The original ends with a nil pointer here.
    const { helmParameterOverrides } = await queries().service.getAppDetails(app, signal);
    assert.equal(helmParameterOverrides, undefined);
  });

  it('asks for the default project when an application has none', async () => {
    const { service, asked } = queries();
    await service.getAppProject('', signal);
    await service.getAppProject('team', signal);
    assert.deepEqual(asked, ['default', 'team']);
  });

  it('says that a project is missing', async () => {
    const { service } = queries({
      getProject: () => Promise.reject(new ArgoError('NOT_FOUND', 'appprojects "x" not found')),
    });
    await assert.rejects(service.getAppProject('x', signal), {
      code: 'NOT_FOUND',
      message: 'cannot get application project appprojects "x" not found',
    });
  });
});
