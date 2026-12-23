/** Conditions of triggers, compared with the original. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { originalAnswers } from '../support/conformance.ts';
import {
  answerOf,
  apiOf,
  appOf,
  CONTEXT,
  forOracle,
  guestbook,
  ORACLE,
  surroundings,
  type World,
} from './support.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';

/** Expressions for `when`. */
const CONDITIONS = [
  '',
  'true',
  'false',
  '"true"',
  '1',
  'nil',
  'app',
  "app.metadata.name == 'guestbook'",
  "app.metadata.labels['team'] == 'blue'",
  'app.metadata.missing.more',
  'app.metadata.missing?.more == nil',
  'app.metadata.missing == nil',
  "app.metadata?.annotations?.['note'] contains 'b'",
  'app.metadata.generation == 1234567',
  'app.metadata.generation > 5 and app.metadata.generation < 1e9',
  'app.metadata.generation / 2 == 617283.5',
  'app.status.operationState.operation.retry.limit == 5',
  "app.status.operationState.phase in ['Succeeded'] and app.status.health.status == 'Healthy'",
  "app.status.operationState != nil and app.status.operationState.phase in ['Error', 'Failed']",
  "app.status?.operationState.phase in ['Running']",
  "app.status.sync.status == 'Unknown'",
  "appProject.metadata.annotations.channel == 'project-channel'",
  'appProject.metadata.generation == 3',
  'appProject.spec.none == nil',
  "context.environment == 'test'",
  "context.limit == '5'",
  'context.limit == 5',
  "context.missing == ''",
  "context.notificationType == ''",
  'len(context) == 4',
  'string(secrets.token) == "x"',
  'secrets.token == nil',
  'secrets.missing == nil',
  'len(secrets.token) == 3',
  // Times.
  'time.Now().Sub(time.Parse(app.status.operationState.finishedAt)).Hours() > 1',
  'time.Now().Sub(time.Parse(app.status.operationState.finishedAt)).Minutes() < 5',
  'time.Parse(app.status.operationState.startedAt).Year() == 2024',
  'time.Parse(app.status.operationState.startedAt).Format("2006") == "2024"',
  'time.Parse(app.status.operationState.startedAt).Add(time.Hour).Format(time.RFC822) == "01 May 24 11:00 UTC"',
  'time.Parse("nonsense")',
  'time.Parse()',
  'time.Parse(5)',
  'time.Hour.Minutes() == 60',
  'time.Second > time.Millisecond',
  'time.Nope',
  // Texts.
  "strings.ReplaceAll('a.b.c', '.', '-') == 'a-b-c'",
  "strings.ToUpper('aßé') == 'AßÉ'",
  "strings.ToLower('ABÇ') == 'abç'",
  "strings.ToLower(app.metadata.name + 'X') == 'guestbookx'",
  "strings.ReplaceAll('a', 'b')",
  'strings.ToLower(5)',
  'strings.Repeat("a", 5)',
  // Repositories.
  "repo.RepoURLToHTTPS('git@github.com:a/b.git') == 'https://github.com/a/b'",
  "repo.FullNameByRepoURL(app.spec.source.repoURL) == 'example/guestbook'",
  "repo.FullNameByRepoURL('nonsense')",
  "repo.QueryEscape('a b&c') == 'a+b%26c'",
  "repo.GetCommitMetadata(app.status.sync.revision).Author contains 'Example'",
  "repo.GetCommitMetadata(app.status.sync.revision).Message startsWith 'Fix'",
  "repo.GetCommitMetadata(app.status.sync.revision).Date.Format('2006-01-02') == '2024-04-30'",
  'repo.GetCommitMetadata(app.status.sync.revision).Date.Year() == 2024',
  "'latest' in repo.GetCommitMetadata(app.status.sync.revision).Tags",
  "repo.GetCommitMetadata('none').Message == '' and len(repo.GetCommitMetadata('none').Tags) == 0",
  "repo.GetCommitMetadata('unknown').Message == ''",
  "repo.GetCommitMetadata('unknown').Message == '' or true",
  `repo.GetCommitMetadata('${SHA}').Nope`,
  'repo.GetCommitMetadata()',
  "repo.GetAppDetails().Type == 'Helm'",
  "repo.GetAppDetails().Helm.GetParameterValueByName('image.tag') == '1.0'",
  "repo.GetAppDetails().Helm.GetParameterValueByName('replicas') == '5'",
  "repo.GetAppDetails().Helm.GetParameterValueByName('nope') == ''",
  "repo.GetAppDetails().Helm.GetFileParameterPathByName('config') == 'files/config.txt'",
  "repo.GetAppDetails().Helm.HelmParameterOverrides[0].Value == '5'",
  "repo.GetAppDetails().Helm.HelmAppSpec.Name == 'guestbook'",
  "repo.GetAppDetails().Helm.Values contains 'a: 1'",
  'repo.GetAppDetails().Helm.Parameters[0].ForceString',
  'len(repo.GetAppDetails().Helm.ValueFiles) == 2',
  'repo.GetAppDetails().Kustomize == nil',
  'repo.GetAppDetails().Directory == nil',
  'repo.Nope()',
  'sync.GetInfoItem()',
  'nope == nil',
  'filter([1, 2, 3], # > 1) == [2, 3]',
];

const ONCE_PER = [
  '',
  'app.status.sync.revision',
  'app.status.operationState.syncResult.revision',
  'app.metadata.generation',
  'app.metadata.missing',
  'app.metadata.missing.more',
  'app.metadata.labels',
  "[1, 'a', nil, 2.5, true]",
  'time.Parse(app.status.operationState.startedAt)',
  'time.Hour',
  'repo.GetCommitMetadata(app.status.sync.revision).Author',
  "repo.GetCommitMetadata('unknown')",
  'secrets.token',
  'context',
  'nil',
  "''",
];

const quote = (source: string): string => JSON.stringify(source);
const base = { ...surroundings, app: guestbook };
const world = (conditions: string, more: Partial<World> = {}): World => ({
  ...base,
  data: { context: CONTEXT, 'trigger.x': conditions },
  ...more,
});

const CASES: [name: string, world: World][] = [
  ...CONDITIONS.map((when): [string, World] => [
    `when: ${when}`,
    world(`- when: ${quote(when)}\n  send: [a, b]`),
  ]),
  ...ONCE_PER.map((once): [string, World] => [
    `oncePer: ${once}`,
    world(
      `- when: "true"\n  oncePer: ${quote(once)}\n- when: "false"\n  oncePer: ${quote(once)}\n  send: [t]`,
    ),
  ]),
  ['self-service has no secrets', world('- when: secrets == nil', { selfService: true })],
  ['self-service with a secret', world('- when: secrets.token == nil', { selfService: true })],
  ['no project', world('- when: "appProject == {}"', { projects: {} })],
  ['no details', { app: guestbook, data: { 'trigger.x': "- when: repo.GetAppDetails().Type == ''" } }],
  [
    'no application details',
    world("- when: repo.GetAppDetails().Type == 'Kustomize'", {
      details: { type: 'Kustomize', kustomize: { images: ['a:1'] } },
    }),
  ],
  [
    'images',
    world("- when: repo.GetAppDetails().Kustomize.Images == ['a:1']", {
      details: { type: 'Kustomize', kustomize: { images: ['a:1'] } },
    }),
  ],
  [
    'helm of a directory',
    world("- when: repo.GetAppDetails().Helm.GetParameterValueByName('a') == ''", {
      details: { type: 'Directory', directory: {} },
    }),
  ],
  [
    'context overrides variables',
    world('- when: context.notificationType == "x"', {
      data: { context: 'notificationType: x', 'trigger.x': '- when: context.notificationType == "x"' },
    }),
  ],
];

describe('triggers', () => {
  const expected = originalAnswers(
    'notifications/triggers',
    CASES.map(([, p]) => ({ op: 'trigger', p: { world: forOracle(p), trigger: 'x' } })),
    ORACLE,
  );
  for (const [index, [name, p]] of CASES.entries()) {
    it(name, async () => {
      const answer = await answerOf(async () => {
        const results = await apiOf(p).runTrigger('x', appOf(p), AbortSignal.timeout(5000));
        return results.map(({ key, oncePer, templates, isTriggered }) => ({
          Key: key,
          OncePer: oncePer,
          Templates: templates.length > 0 ? templates : null,
          Triggered: isTriggered,
        }));
      });
      assert.deepEqual(answer, expected[index]);
    });
  }

  it('rejects an unknown trigger', async () => {
    const unknown = world('[]');
    await assert.rejects(apiOf(unknown).runTrigger('y', appOf(unknown), AbortSignal.timeout(5000)), {
      message: "trigger 'y' is not configured",
    });
  });
});
