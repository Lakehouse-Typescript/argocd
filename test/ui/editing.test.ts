import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Application } from '../../src/api/types.ts';
import {
  checkDocument,
  documentText,
  editableText,
  readDocument,
  readEditablePart,
  withChanges,
  withoutEmptyRows,
  withoutServerFields,
} from '../../src/ui/lib/documents.ts';
import { parseKnownHosts, toBase64 } from '../../src/ui/lib/known-hosts.ts';
import { formatPolicy, newPolicy, parsePolicy } from '../../src/ui/lib/policies.ts';
import {
  credentialsOf,
  methodOf,
  methodsFor,
  repositoryOf,
  repositoryProblem,
} from '../../src/ui/lib/repositories.ts';
import { resourceKey } from '../../src/ui/lib/resource-tree.ts';
import { describeSchedule } from '../../src/ui/lib/schedule.ts';
import { kindOf, newApplication, problemOf, tidyApplication, toolOf } from '../../src/ui/lib/spec.ts';
import {
  dangersOf,
  isDuration,
  optionValue,
  type SyncChoice,
  syncRequest,
  withOption,
} from '../../src/ui/lib/sync-options.ts';

const GUESTBOOK: Application = {
  metadata: {
    name: 'guestbook',
    namespace: 'argocd',
    resourceVersion: '7',
    labels: { team: 'web' },
    annotations: { note: 'old' },
    managedFields: [{ manager: 'argocd' }],
  },
  spec: {
    project: 'default',
    source: { repoURL: 'https://git.example.com/apps.git', path: 'guestbook', targetRevision: 'main' },
    destination: { name: 'east', namespace: 'web' },
  },
  status: {
    sync: { status: 'OutOfSync' },
    resources: [
      { version: 'v1', kind: 'Service', namespace: 'web', name: 'web', status: 'Synced' },
      {
        version: 'v1',
        kind: 'ConfigMap',
        namespace: 'web',
        name: 'old',
        status: 'OutOfSync',
        requiresPruning: true,
      },
      { group: 'batch', version: 'v1', kind: 'Job', namespace: 'web', name: 'migrate', hook: true },
    ],
  },
};

describe('objects as YAML', () => {
  it('shows only what a person may change', () => {
    const text = editableText(GUESTBOOK);
    for (const hidden of ['managedFields', 'resourceVersion', 'status'])
      assert.ok(!text.includes(hidden), hidden);
    assert.match(text, /team: web/);
  });

  it('takes out what is taken out of the text', () => {
    const text = editableText(GUESTBOOK).replace(/ {2}annotations:\n {4}note: old\n/, '');
    const edited = readEditablePart('Application', GUESTBOOK, text);
    assert.equal(edited.metadata.annotations, undefined);
    assert.equal(edited.metadata.resourceVersion, '7');
  });

  it('keeps what others have changed in the meantime', () => {
    const { metadata, spec } = GUESTBOOK;
    const latest = {
      ...GUESTBOOK,
      metadata: { ...metadata, resourceVersion: '9', labels: { team: 'web', added: 'yes' } },
      spec: { ...spec, project: 'moved' },
    };
    const after = {
      ...GUESTBOOK,
      metadata: { ...metadata, annotations: {} },
      spec: { ...spec, destination: { name: 'west', namespace: 'web' } },
    };
    const saved = withChanges(latest, GUESTBOOK, after);
    assert.equal(saved.spec.project, 'moved');
    assert.equal(saved.spec.destination.name, 'west');
    assert.deepEqual(saved.metadata.labels, { team: 'web', added: 'yes' });
    assert.equal(saved.metadata.annotations, undefined);
    assert.equal(saved.metadata.resourceVersion, '9');
  });

  it('takes out what the server has written before an object is sent as a new one', () => {
    assert.deepEqual(Object.keys(withoutServerFields(GUESTBOOK).metadata), [
      'name',
      'namespace',
      'labels',
      'annotations',
    ]);
  });

  it('reads whole objects and says what is wrong with others', () => {
    const text = documentText('Application', GUESTBOOK);
    assert.equal(readDocument('Application', text).metadata.name, 'guestbook');
    const cases: [text: string, message: RegExp][] = [
      ['- a', /not an object/],
      ['kind: Secret\nmetadata: {}', /This is a Secret, but Application is needed/],
      ['metadata: {}', /spec is missing/],
      ['spec: {}', /metadata is missing/],
      ['metadata: {}\nspec: {}', /spec.destination is missing/],
      ['a: [', /./],
    ];
    for (const [broken, message] of cases) assert.throws(() => readDocument('Application', broken), message);
    assert.throws(() => checkDocument('ApplicationSet', { metadata: {}, spec: {} }), /spec.template/);
    assert.doesNotThrow(() => checkDocument('AppProject', { metadata: {}, spec: {} }));
  });
});

describe('the spec of an application', () => {
  it('leaves out what the forms leave behind', () => {
    const tidy = tidyApplication({
      ...GUESTBOOK,
      spec: {
        ...GUESTBOOK.spec,
        source: {
          repoURL: 'https://git.example.com/a.git',
          path: '',
          targetRevision: '',
          helm: { valueFiles: [] },
        },
        syncPolicy: { syncOptions: [] },
        info: [],
      },
    });
    assert.deepEqual(tidy.spec, {
      project: 'default',
      source: { repoURL: 'https://git.example.com/a.git' },
      destination: { name: 'east', namespace: 'web' },
    });
  });
  it('leaves out rows that were not filled in, but nothing that belongs to a chart', () => {
    const helm = {
      valueFiles: ['', 'values.yaml'],
      parameters: [{ name: '', value: '', forceString: false }],
      valuesObject: { hosts: [''], flags: [false] },
    };
    const source = { repoURL: 'https://git.example.com/a.git', helm };
    const tidy = tidyApplication({ ...GUESTBOOK, spec: { ...GUESTBOOK.spec, source } });
    assert.deepEqual(tidy.spec.source?.helm, {
      valueFiles: ['values.yaml'],
      valuesObject: { hosts: [''], flags: [false] },
    });
    const rules = {
      clusterResourceWhitelist: [
        { group: '', kind: '' },
        { group: '', kind: 'Namespace' },
      ],
    };
    assert.deepEqual(withoutEmptyRows(rules), {
      clusterResourceWhitelist: [{ group: '', kind: 'Namespace' }],
    });
  });
  it('knows the kinds of sources and their tools', () => {
    assert.equal(kindOf({ repoURL: 'oci://registry.example.com/a' }), 'oci');
    assert.equal(kindOf({ repoURL: 'https://charts.example.com', chart: 'web' }), 'helm');
    assert.equal(toolOf({ repoURL: 'https://charts.example.com', chart: 'web' }), 'helm');
    assert.equal(toolOf({ repoURL: 'x', kustomize: {} }), 'kustomize');
    assert.equal(toolOf({ repoURL: 'x' }), undefined);
  });
  it('names the first problem', () => {
    assert.match(problemOf(newApplication()) ?? '', /needs a name/);
    assert.equal(problemOf(GUESTBOOK), undefined);
    const chart = { repoURL: 'https://charts.example.com', chart: 'web' };
    assert.match(problemOf({ ...GUESTBOOK, spec: { ...GUESTBOOK.spec, source: chart } }) ?? '', /version/);
  });
});

const CHOICE: SyncChoice = {
  revisions: ['main'],
  isPruning: false,
  isDryRun: false,
  isApplyOnly: false,
  isForced: false,
  options: [],
  retry: undefined,
  resources: undefined,
};

describe('a sync', () => {
  it('asks for all resources unless some are chosen', () => {
    assert.deepEqual(syncRequest(GUESTBOOK, CHOICE), {
      appNamespace: 'argocd',
      revision: 'main',
      prune: false,
      dryRun: false,
      strategy: { hook: { force: false } },
      resources: null,
      syncOptions: { items: [] },
    });
    const resources = new Set([resourceKey({ kind: 'Service', namespace: 'web', name: 'web' })]);
    const request = syncRequest(GUESTBOOK, { ...CHOICE, resources, isApplyOnly: true, isForced: true });
    assert.deepEqual(request.resources, [{ group: '', kind: 'Service', namespace: 'web', name: 'web' }]);
    assert.deepEqual(request.strategy, { apply: { force: true } });
  });
  it('sends only the changed revisions of several sources', () => {
    const { source: _, ...spec } = GUESTBOOK.spec;
    const sources = ['main', '1.2.0', 'main'].map((targetRevision) => ({
      repoURL: 'https://a.example.com',
      targetRevision,
    }));
    const request = syncRequest(
      { ...GUESTBOOK, spec: { ...spec, sources } },
      { ...CHOICE, revisions: ['main', '1.3.0', ''] },
    );
    assert.deepEqual([request.revisions, request.sourcePositions], [['1.3.0'], [2]]);
    assert.equal(request.revision, undefined);
  });
  it('names what it would destroy', () => {
    const dangers = dangersOf(GUESTBOOK, { ...CHOICE, isPruning: true, options: ['Replace=true'] });
    assert.deepEqual(dangers, {
      pruned: ['ConfigMap/old'],
      isEverythingPruned: false,
      isReplacing: true,
      isForced: false,
    });
    assert.deepEqual(dangersOf(GUESTBOOK, CHOICE).pruned, []);
  });
  it('reads and writes options', () => {
    const options = withOption(['Prune=true', 'Replace=true'], 'Replace', 'false');
    assert.deepEqual(options, ['Prune=true', 'Replace=false']);
    assert.equal(optionValue(options, 'Replace'), 'false');
    assert.deepEqual(withOption(options, 'Prune', undefined), ['Replace=false']);
    for (const text of ['5s', '1h10m', '1.5m']) assert.ok(isDuration(text));
    for (const text of ['', '5', 'soon', '-1s']) assert.ok(!isDuration(text));
  });
});

describe('rules of roles', () => {
  it('survive a round trip', () => {
    const text = 'p, proj:web:deployer, applications, action/apps/Deployment/restart, web/*, allow';
    const policy = parsePolicy(text);
    assert.ok(policy);
    assert.equal(formatPolicy('web', 'deployer', policy), text);
    assert.equal(newPolicy('web').object, 'web/*');
  });
  it('are left alone when they are something else', () => {
    for (const text of ['g, alice, proj:web:deployer', 'p, a, b', '', 'p, a, b, c, d, allow, more'])
      assert.equal(parsePolicy(text), undefined, text);
  });
});

describe('known hosts', () => {
  it('reads the output of ssh-keyscan', () => {
    const entries = parseKnownHosts(
      '# git.example.com:22 SSH-2.0\ngit.example.com,192.0.2.7 ssh-ed25519 AAAA comment\n\n[git.example.com]:2222 ecdsa-sha2-nistp256 BBBB\n',
    );
    assert.deepEqual(
      entries.map(({ serverName, certSubType, certData }) => [serverName, certSubType, atob(certData ?? '')]),
      [
        ['git.example.com', 'ssh-ed25519', 'AAAA'],
        ['192.0.2.7', 'ssh-ed25519', 'AAAA'],
        ['[git.example.com]:2222', 'ecdsa-sha2-nistp256', 'BBBB'],
      ],
    );
  });
  it('names the broken line', () => {
    assert.throws(() => parseKnownHosts('a ssh-rsa A\nnonsense'), /Line 2/);
    assert.throws(() => parseKnownHosts('# only a comment'), /at least one/);
  });
  it('writes Base64 of any text', () => assert.equal(toBase64('ü'), Buffer.from('ü').toString('base64')));
});

describe('repositories', () => {
  const draft = {
    url: ' https://git.example.com/a.git ',
    type: 'git',
    username: 'bot',
    password: 'x',
    sshPrivateKey: 'old',
  };
  it('sends only the secrets of the chosen method', () => {
    assert.deepEqual(repositoryOf(draft, 'password'), {
      type: 'git',
      username: 'bot',
      password: 'x',
      repo: 'https://git.example.com/a.git',
    });
    assert.deepEqual(repositoryOf(draft, 'none'), { type: 'git', repo: 'https://git.example.com/a.git' });
  });
  it('leaves out what shared credentials do not have', () => {
    const all = {
      ...draft,
      name: 'a',
      project: 'web',
      insecure: true,
      enableLfs: true,
      proxy: 'http://proxy.example.com',
    };
    assert.deepEqual(credentialsOf(all, 'none'), {
      type: 'git',
      proxy: 'http://proxy.example.com',
      url: 'https://git.example.com/a.git',
    });
  });
  it('writes the addresses of charts in registries without a scheme', () =>
    assert.equal(
      repositoryOf({ url: 'oci://registry.example.com/charts', type: 'helm', enableOCI: true }, 'none').repo,
      'registry.example.com/charts',
    ));
  it('offers the methods that fit', () => {
    assert.deepEqual(methodsFor('git', 'git@git.example.com:a.git'), ['none', 'ssh']);
    assert.ok(!methodsFor('git', 'https://git.example.com').includes('ssh'));
    assert.equal(methodOf({ username: 'bot' }), 'password');
  });
  it('names what is missing', () => {
    assert.match(repositoryProblem({ url: '' }, 'none') ?? '', /address/);
    assert.match(repositoryProblem({ ...draft, tlsClientCertData: 'x' }, 'password') ?? '', /certificate/);
    assert.equal(repositoryProblem(draft, 'password'), undefined);
    assert.match(repositoryProblem({ url: 'x', githubAppID: 1 }, 'github') ?? '', /installation/);
  });
});

describe('describeSchedule', () => {
  const cases: [string, string | undefined][] = [
    ['0 22 * * *', 'every day at 22:00'],
    ['30 6,18 * * 1-5', 'Monday to Friday at 06:30 and 18:30'],
    ['0 0 * * sat,sun', 'Saturday, Sunday at 00:00'],
    ['15 * * * *', 'every hour at minute 15'],
    ['* * * * *', 'every minute'],
    ['*/5 * * * *', undefined],
    ['0 0 1 * *', undefined],
    ['0 25 * * *', undefined],
    ['nonsense', undefined],
  ];
  for (const [schedule, text] of cases)
    it(`says ${schedule}`, () => assert.equal(describeSchedule(schedule), text));
});
