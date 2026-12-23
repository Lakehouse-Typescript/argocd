import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AppProject } from '../../src/api/types.ts';
import { errorMessage, isArgoError } from '../../src/errors.ts';
import { silentLogger } from '../../src/log.ts';
import {
  type AccessRequest,
  BUILTIN_POLICY,
  DEFAULT_SCOPES,
  Enforcer,
  ProjectAwareEnforcer,
  parsePolicy,
  policyCsv,
  projectPolicyText,
  projectRoleOf,
  type Subject,
  validatePolicy,
} from '../../src/rbac/index.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';

const ORACLE = '/opt/oracle/bin/oracle-policy';

function enforcerWith(userPolicy: string, builtin = ''): Enforcer {
  const enforcer = new Enforcer();
  enforcer.setBuiltinPolicy(builtin);
  enforcer.setUserPolicy(userPolicy);
  return enforcer;
}

describe('policy text', () => {
  test('has the built-in policy of the original', () => {
    const [answer] = originalAnswers('rbac/builtin', [{ op: 'builtinPolicy', p: null }], ORACLE);
    assert.equal(BUILTIN_POLICY, answer?.result);
  });

  test('joins the policies of a config map', () => {
    assert.equal(policyCsv({}), '');
    assert.equal(policyCsv({ 'policy.csv': 'policy1\npolicy2', UnrelatedKey: 'x' }), 'policy1\npolicy2');
    const data = {
      UnrelatedKey: 'x',
      'policy.B.csv': 'policyb',
      'policy.A.csv': 'policya',
      'policy.C.csv': 'policyc',
      'policy.csv': 'policy1',
    };
    assert.equal(policyCsv(data), 'policy1\npolicya\npolicyb\npolicyc');
  });

  test('accepts and refuses the lines of the original table', () => {
    for (const line of [
      'p, role:Myrole, applications, *, myproj/*, allow',
      'g, org:team, role:org-admin',
      '',
      '# x',
    ]) {
      assert.doesNotThrow(() => parsePolicy(line), line);
    }
    const bad = [
      'p',
      'Some comment',
      'agh, foo, bar',
      'p, role:Myrole, applications, *, myproj/* allow',
      ', role:Myrole, applications, *, myproj/*, allow',
    ];
    for (const line of bad) assert.throws(() => parsePolicy(line), /invalid RBAC policy/, line);
  });

  test('validates policies', () => {
    const good = [
      'p, role:admin, projects, delete, *, allow',
      '',
      '#',
      'p, "role,admin", projects, delete, *, allow',
      ' p, role:admin, projects, delete, *, allow ',
    ];
    for (const policy of good) assert.doesNotThrow(() => validatePolicy(policy), policy);
    for (const policy of ['this, is, not, a, good, policy', 'this\ttoo']) {
      assert.throws(() => validatePolicy(policy), { message: `policy syntax error: ${policy}` });
    }
  });

  test('warns about roles without permissions', () => {
    const warningsOf = (policy: string): string[] => {
      const warnings: string[] = [];
      validatePolicy(policy, { ...silentLogger, warn: (message) => warnings.push(message) });
      return warnings;
    };
    const roles = 'p, role:depA, *, get, foo/obj, allow\np, role:depB, *, get, foo/obj, deny\n';
    assert.deepEqual(warningsOf(`${roles}g, depA, role:depA\ng, depB, role:depB`), []);
    assert.deepEqual(warningsOf(`${roles}g, depC, role:depC\ng, role:depC, role:depA`), []);
    assert.deepEqual(warningsOf(`${roles}g, depC, role:depC`), [
      'user defined roles not found in policies: role:depC',
    ]);
  });
});

describe('enforcer', () => {
  test('knows the roles of the built-in policy', () => {
    const enforcer = enforcerWith('');
    assert.equal(enforcer.enforce('admin', 'applications', 'get', 'foo/bar'), false);
    enforcer.setBuiltinPolicy(BUILTIN_POLICY);
    for (const action of [
      'get',
      'delete',
      'rollback',
      'update/apps/Deployment/x/y',
      'action/apps/Deployment/restart',
    ]) {
      assert.equal(enforcer.enforce('role:admin', 'applications', action, 'foo/bar'), true, action);
      assert.equal(enforcer.enforce('admin', 'applications', action, 'foo/bar'), true, action);
      assert.equal(
        enforcer.enforce('role:readonly', 'applications', action, 'foo/bar'),
        action === 'get',
        action,
      );
    }
  });

  test('has a default role', () => {
    const enforcer = enforcerWith('', BUILTIN_POLICY);
    assert.equal(enforcer.enforce('bob', 'applications', 'get', 'foo/bar'), false);
    enforcer.setDefaultRole('role:readonly');
    assert.equal(enforcer.enforce('bob', 'applications', 'get', 'foo/bar'), true);
    assert.equal(
      enforcerWith('').enforceWithProject('x', BUILTIN_POLICY, 'bob', 'applications', 'get', 'foo/bar'),
      false,
    );
  });

  test('can be turned off', () => {
    const enforcer = enforcerWith('p, alice, *, get, foo/obj, allow\np, mike, *, get, foo/obj, deny');
    enforcer.setClaimsEnforcer(() => false);
    const cases: [Subject, string, string][] = [
      ['alice', 'applications/resources', 'delete'],
      ['mike', 'applications', 'get'],
      [undefined, 'applications/resources', 'delete'],
      [{}, 'applications/resources', 'delete'],
    ];
    assert.equal(enforcer.enforce('alice', 'applications', 'get', 'foo/obj'), true);
    for (const [subject, ...request] of cases)
      assert.equal(enforcer.enforce(subject, ...request, 'foo/obj'), false);
    enforcer.setEnabled(false);
    for (const [subject, ...request] of cases)
      assert.equal(enforcer.enforce(subject, ...request, 'foo/obj'), true);
  });

  test('uses a changed policy at once', () => {
    const enforcer = new Enforcer();
    const allowed = (name: string): boolean => enforcer.enforce(name, 'applications', 'get', 'foo/obj');
    for (const set of ['setUserPolicy', 'setBuiltinPolicy'] as const) {
      enforcer[set]('p, alice, *, get, foo/obj, allow');
      assert.deepEqual([allowed('alice'), allowed('bob')], [true, false]);
      enforcer[set]('p, bob, *, get, foo/obj, allow');
      assert.deepEqual([allowed('alice'), allowed('bob')], [false, true]);
      enforcer[set]('');
      assert.deepEqual([allowed('alice'), allowed('bob')], [false, false]);
    }
  });

  test('refuses every request while the user policy is malformed', () => {
    const enforcer = enforcerWith('', BUILTIN_POLICY);
    assert.throws(() => enforcer.setUserPolicy('p, nonsense'), {
      message:
        'error loading RBAC policy: error creating casbin enforcer: error loading policy line: invalid RBAC policy: p, nonsense',
    });
    assert.throws(() => enforcer.enforce('admin', 'applications', 'get', 'foo/bar'), /invalid RBAC policy/);
  });

  test('leaves a malformed policy of a project out', () => {
    const enforcer = enforcerWith('', BUILTIN_POLICY);
    for (const policy of ['', 'this, is, not, a, good, policy']) {
      assert.equal(
        enforcer.enforceWithProject('x', policy, 'admin', 'applications', 'update', 'foo/bar'),
        true,
      );
      assert.equal(
        enforcer.enforceWithProject('x', policy, 'role:readonly', 'applications', 'update', 'foo/bar'),
        false,
      );
    }
  });

  test('matches with globs or regular expressions', () => {
    const glob = enforcerWith('p, alice, clusters, get, "https://github.com/*/*.git", allow');
    assert.equal(glob.enforce('alice', 'clusters', 'get', 'https://github.com/argoproj/argo-cd.git'), true);
    assert.equal(glob.enforce('alice', 'clusters', 'get', 'https://github.com/argo-cd.git'), false);
    const regex = new Enforcer();
    regex.applyConfig({
      'policy.matchMode': 'regex',
      'policy.csv': 'p, alice, clusters, get, "https://github.com/argo[a-z]{4}/argo-[a-z]+.git", allow',
    });
    assert.equal(regex.enforce('alice', 'clusters', 'get', 'https://github.com/argoproj/argo-cd.git'), true);
    assert.equal(
      regex.enforce('alice', 'clusters', 'get', 'https://github.com/argoproj/1argo-cd.git'),
      false,
    );
  });

  test('describes a refused request', () => {
    const enforcer = enforcerWith('');
    const messageOf = (subject: Subject): string => {
      try {
        enforcer.enforceOrThrow(subject, 'applications', 'get', 'foo/bar');
      } catch (error) {
        assert.ok(isArgoError(error, 'PERMISSION_DENIED'));
        return error.message;
      }
      return '';
    };
    assert.equal(messageOf('admin'), 'permission denied: applications, get, foo/bar');
    assert.equal(messageOf({ exp: 1 }), 'permission denied: applications, get, foo/bar');
    const sub = 'proj:default:admin';
    assert.equal(messageOf({ sub }), `permission denied: applications, get, foo/bar, sub: ${sub}`);
    assert.match(
      messageOf({ sub, iat: 1593035962 }),
      /sub: proj:default:admin, iat: 2020-06-2\dT\d\d:\d9:22(Z|[+-])/,
    );
  });
});

const PROJECT: AppProject = {
  metadata: { name: 'my-proj', namespace: 'argocd' },
  spec: {
    roles: [
      {
        name: 'my-role',
        policies: [
          'p, proj:my-proj:my-role, applications, create, my-proj/*, allow',
          'p, proj:my-proj:my-role, logs, get, my-proj/*, allow',
          'p, proj:my-proj:my-role, exec, create, my-proj/*, allow',
        ],
        groups: ['my-org:my-team'],
        jwtTokens: [{ iat: 1234 }],
      },
    ],
  },
};

describe('enforcer for claims', () => {
  const enforcer = new Enforcer();
  const claimsEnforcer = new ProjectAwareEnforcer(enforcer, (name) =>
    name === 'my-proj' ? PROJECT : undefined,
  );
  enforcer.setClaimsEnforcer((claims, request) => claimsEnforcer.enforceClaims(claims, request));
  const requests: AccessRequest[] = [
    ['applications', 'create', 'my-proj/my-app'],
    ['logs', 'get', 'my-proj/my-app'],
    ['exec', 'create', 'my-proj/my-app'],
  ];
  const policyFor = (name: string, project: string): string =>
    requests
      .map(([resource, action]) => `p, ${name}, ${resource}, ${action}, ${project}/*, allow`)
      .join('\n');

  test('takes users, groups and tokens from the project and the policies', () => {
    enforcer.setBuiltinPolicy(policyFor('alice', 'my-proj'));
    enforcer.setUserPolicy(policyFor('bob', 'my-proj'));
    const allowed = [
      { sub: 'alice' },
      { sub: 'bob' },
      { sub: 'qwertyuiop', federated_claims: { user_id: 'bob' } },
      { sub: 'proj:my-proj:my-role', iat: 1234 },
      { groups: ['my-org:my-team'] },
    ];
    for (const request of requests) {
      for (const claims of allowed)
        assert.equal(enforcer.enforce(claims, ...request), true, JSON.stringify(claims));
      assert.equal(enforcer.enforce({ sub: 'cathy' }, ...request), false);
      assert.equal(enforcer.enforce({ sub: 'proj:other:my-role' }, ...request), false);
    }
    const claims = { 'cognito:groups': ['my-org:my-team'] };
    assert.equal(enforcer.enforce(claims, 'applications', 'create', 'my-proj/my-app'), false);
    claimsEnforcer.scopes = ['cognito:groups'];
    assert.equal(enforcer.enforce(claims, 'applications', 'create', 'my-proj/my-app'), true);
    claimsEnforcer.scopes = DEFAULT_SCOPES;
  });

  test('uses changed policies', () => {
    enforcer.setBuiltinPolicy(policyFor('alice', 'my-proj2'));
    enforcer.setUserPolicy(policyFor('bob', 'my-proj2'));
    for (const sub of ['alice', 'bob']) {
      for (const [resource, action] of requests) {
        assert.equal(enforcer.enforce({ sub }, resource, action, 'my-proj2/my-app'), true);
        assert.equal(enforcer.enforce({ sub }, resource, action, 'my-proj/my-app'), false);
      }
    }
  });

  test('names the project role of a subject', () => {
    assert.deepEqual(projectRoleOf('proj:a:b'), { project: 'a', role: 'b' });
    for (const subject of ['proj:a', 'proj:a:b:c', 'admin', ''])
      assert.equal(projectRoleOf(subject), undefined);
  });
});

/** Words that make requests and policies meet often. */
const WORDS = {
  user: [
    'alice',
    'bob',
    'team-a',
    'team-b',
    'role:dev',
    'role:ops',
    'role:x',
    'admin',
    'proj:web:ci',
    'proj:api:ci',
    '',
  ],
  resource: [
    'applications',
    'projects',
    'logs',
    'clusters',
    'repositories',
    'write-repositories',
    'extensions',
  ],
  action: [
    'get',
    'sync',
    'update',
    'update/apps/Deployment/web/x',
    'action/apps/Deployment/restart',
    'delete',
  ],
  object: [
    'web/app',
    'web/ns/app',
    'api/app',
    'web',
    'api',
    'other/x',
    'web/https://git.example.com/r.git',
    'app',
  ],
};
const GLOBS = {
  resource: ['*', 'app*', '{logs,clusters}', '*repositories', '[a-c]*'],
  action: ['*', 'update/*', 'action/*', 'action/apps/*/restart', '{get,sync}', 'update/**', '[', 'g?t'],
  object: [
    '*',
    '*/*',
    'web/*',
    '{web,api}/*',
    'web/ns/*',
    '*/app',
    'web/https://git.example.com/*',
    'w?b/*',
    'web*',
  ],
};
const REGEXES = ['.*', '^get$', 'app', '^web/.*', '(web|api)/', 'x?', '[', '^(', 'update/'];

function randomPolicy(random: Random, isRegex: boolean, project = ''): string {
  const pattern = (field: keyof typeof GLOBS): string => {
    if (random.chance(0.2)) return random.pick(WORDS[field]);
    return random.pick(isRegex ? REGEXES : GLOBS[field]);
  };
  return Array.from({ length: random.int(20) }, () => {
    if (random.chance(0.4)) return `g, ${random.pick(WORDS.user)}, ${random.pick(WORDS.user)}`;
    if (random.chance(0.03))
      return random.pick(['# note', '', 'g, a, b, c', 'p, a', 'r, a', 'p, "a"b, c, d, e, f']);
    const subject = project !== '' && random.chance(0.6) ? `proj:${project}:ci` : random.pick(WORDS.user);
    const effect = random.pick(['allow', 'allow', 'allow', 'deny', 'Allow']);
    const fields = [pattern('resource'), pattern('action'), pattern('object')].map((text) => `"${text}"`);
    return ['p', subject, ...fields, effect].join(random.pick([',', ', ']));
  }).join('\n');
}

function randomSubject(random: Random): Subject {
  if (random.chance(0.4)) return random.pick(WORDS.user);
  const groups = () => Array.from({ length: random.int(3) }, () => random.pick(WORDS.user));
  return {
    ...(random.chance(0.8) && { sub: random.pick(WORDS.user) }),
    ...(random.chance(0.6) && { groups: random.chance(0.8) ? groups() : random.pick(WORDS.user) }),
    ...(random.chance(0.2) && { roles: groups() }),
    ...(random.chance(0.2) && { federated_claims: { user_id: random.pick(WORDS.user), connector_id: 'x' } }),
    ...(random.chance(0.3) && { iat: random.pick([1700000000, 'x', 12.5]) }),
  };
}

function randomSetup(random: Random) {
  const isRegex = random.chance(0.25);
  const project = (name: string): AppProject => ({
    metadata: { name, namespace: 'argocd' },
    spec: {
      roles: Array.from({ length: random.int(3) }, () => ({
        name: random.pick(['ci', 'dev']),
        policies: randomPolicy(random, isRegex, name).split('\n'),
        groups: Array.from({ length: random.int(3) }, () => random.pick(['team-a', 'team-b', 'bob'])),
      })),
    },
  });
  return {
    builtin: random.chance(0.5) ? BUILTIN_POLICY : 'p, nobody, x, x, x, allow',
    data: {
      ...(random.chance(0.3) && { 'policy.default': random.pick(WORDS.user) }),
      ...(isRegex && { 'policy.matchMode': 'regex' }),
      'policy.csv': randomPolicy(random, isRegex),
      ...(random.chance(0.3) && { 'policy.more.csv': randomPolicy(random, isRegex) }),
    },
    projects: ['web', 'api'].filter(() => random.chance(0.7)).map(project),
    scopes: random.chance(0.2) ? ['roles', 'groups'] : null,
    requests: Array.from({ length: 25 }, () => [
      randomSubject(random) ?? '',
      random.pick(WORDS.resource),
      random.pick(WORDS.action),
      random.pick(WORDS.object),
    ]),
  };
}

function answersFor(setup: ReturnType<typeof randomSetup>): string[] {
  const enforcer = new Enforcer();
  const projects = new Map(setup.projects.map((project) => [project.metadata.name, project]));
  const claimsEnforcer = new ProjectAwareEnforcer(enforcer, (name) => projects.get(name));
  if (setup.scopes !== null) claimsEnforcer.scopes = setup.scopes;
  enforcer.setClaimsEnforcer((claims, request) => claimsEnforcer.enforceClaims(claims, request));
  enforcer.setBuiltinPolicy(setup.builtin);
  enforcer.applyConfig(setup.data);
  return setup.requests.map(([subject, resource, action, object]) => {
    try {
      enforcer.enforceOrThrow(subject, String(resource), String(action), String(object));
      return '';
    } catch (error) {
      return `rpc error: code = PermissionDenied desc = ${errorMessage(error)}`;
    }
  });
}

test('decides random requests like the original', { timeout: 60_000 }, () => {
  process.env.TZ = 'UTC';
  const random = new Random(SEED);
  const calls = Array.from({ length: 1_500 }, () => ({ op: 'rbacEnforce', p: randomSetup(random) }));
  const answers = originalAnswers('rbac/enforce', calls, ORACLE);
  for (const [index, { p }] of calls.entries()) {
    const expected = answers[index];
    if (expected?.error !== undefined) {
      assert.throws(() => answersFor(p), { message: expected.error }, JSON.stringify(p.data));
    } else assert.deepEqual(answersFor(p), expected?.result, JSON.stringify(p));
  }
});

test('puts the policy of a project together like the original', () => {
  const random = new Random(SEED + 1);
  const projects = Array.from({ length: 100 }, () => randomSetup(random).projects).flat();
  const answers = originalAnswers(
    'rbac/project-policies',
    projects.map((p) => ({ op: 'projectPolicies', p })),
    ORACLE,
  );
  for (const [index, project] of projects.entries()) {
    assert.equal(projectPolicyText(project), answers[index]?.result);
  }
});

test('lists 1,000 applications with 2,000 policy lines quickly', () => {
  const enforcer = new Enforcer();
  const claimsEnforcer = new ProjectAwareEnforcer(enforcer, () => undefined);
  enforcer.setClaimsEnforcer((claims, request) => claimsEnforcer.enforceClaims(claims, request));
  enforcer.setBuiltinPolicy(BUILTIN_POLICY);
  const lines = Array.from({ length: 2_000 }, (_, index) =>
    index % 2 === 0
      ? `p, role:dev, applications, get, *-${index}/*, allow`
      : `p, role:dev, applications, *, project-${index}/*, allow`,
  );
  enforcer.setUserPolicy([...lines, 'g, dev-team, role:dev'].join('\n'));
  const claims = {
    sub: 'jane',
    groups: [...Array.from({ length: 50 }, (_, index) => `group-${index}`), 'dev-team'],
  };
  const start = performance.now();
  let allowed = 0;
  for (let index = 0; index < 1_000; index++) {
    if (enforcer.enforce(claims, 'applications', 'get', `project-${index * 3}/app-${index}`)) allowed++;
  }
  const duration = performance.now() - start;
  assert.equal(allowed, 667);
  assert.ok(duration < 500, `took ${duration} ms`);
});
