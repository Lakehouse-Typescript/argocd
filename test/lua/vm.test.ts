import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getString, type JsonObject } from '../../src/json/index.ts';
import {
  executeHealthLua,
  executeResourceAction,
  executeResourceActionDiscovery,
  getHealthScript,
  getResourceAction,
  getResourceActionDiscovery,
  overrideKey,
} from '../../src/lua/index.ts';

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

const rollout: JsonObject = freeze({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Rollout',
  metadata: { name: 'guestbook', labels: { app: 'guestbook' } },
  spec: { replicas: 1, strategy: {}, containers: [{ name: 'a', resources: {} }] },
});

describe('health', () => {
  it('reads the object', () => {
    const script = "return {status = 'Healthy', message = obj.metadata.name .. ' ' .. obj.spec.replicas}";
    assert.deepEqual(executeHealthLua(rollout, script), { status: 'Healthy', message: 'guestbook 1' });
  });

  it('returns text and bytes as UTF-8', () => {
    const script = "return {status = 'Healthy', message = obj.text .. '\\195\\169' .. #obj.text}";
    assert.equal(executeHealthLua({ text: 'ü€😀' }, script)?.message, 'ü€😀é9');
  });

  it('passes what the script prints to the hook', () => {
    const lines: string[] = [];
    const print = (text: string): void => {
      lines.push(text);
    };
    assert.equal(executeHealthLua(rollout, "print('é', 1, nil)", { print }), null);
    assert.deepEqual(lines, ['é\t1\tnil\n']);
  });

  it('reports the position of an error', () => {
    assert.throws(() => executeHealthLua(rollout, 'local a = 1\nreturn obj.status.phase'), {
      name: 'ArgoError',
      code: 'LUA_FAILED',
      message: "<string>:2: attempt to index a non-table object(nil) with key 'phase'",
    });
  });

  it('gives the same answer from the cache of compiled scripts', () => {
    const script = "n = (n or 0) + 1 return {status = 'Healthy', message = tostring(n)}";
    for (let i = 0; i < 3; i++) {
      assert.equal(executeHealthLua(rollout, script)?.message, '1');
    }
  });

  it('a broken script fails every time', () => {
    for (let i = 0; i < 2; i++) {
      assert.throws(() => executeHealthLua(rollout, 'return {'), {
        code: 'LUA_FAILED',
        message: /syntax error/,
      });
    }
  });
});

describe('actions', () => {
  it('leave the object as it was', () => {
    const script = `
      obj.metadata.labels.app = nil
      obj.metadata.labels.other = 'x'
      obj.spec.replicas = tonumber(actionParams.replicas)
      table.insert(obj.spec.containers, 1, {name = 'b'})
      return obj`;
    assert.deepEqual(executeResourceAction(rollout, script, { replicas: '3' }), [
      {
        operation: 'patch',
        resource: {
          apiVersion: 'argoproj.io/v1alpha1',
          kind: 'Rollout',
          metadata: { name: 'guestbook', labels: { other: 'x' } },
          spec: { replicas: 3, strategy: {}, containers: [{ name: 'b' }, { name: 'a', resources: [] }] },
        },
      },
    ]);
  });

  it('the result shares nothing with the object', () => {
    const object = structuredClone(rollout) as { metadata: { labels: JsonObject } };
    const [impacted] = executeResourceAction(object, 'return obj');
    object.metadata.labels.app = 'changed';
    assert.deepEqual(impacted?.resource, rollout);
  });

  it('keep integers as integers', () => {
    const object = { kind: 'A', small: 5n, large: 9007199254740993n, negative: -(2n ** 62n) };
    const [impacted] = executeResourceAction(object, 'obj.sum = obj.small + 1 return obj');
    // Lua has only floating-point numbers, so digits beyond 2^53 are lost, as in Argo CD.
    assert.deepEqual(impacted?.resource, {
      kind: 'A',
      small: 5,
      large: 9007199254740992n,
      negative: -4611686018427388000n,
      sum: 6,
    });
  });

  it('see parameters with any name', () => {
    const parameters = JSON.parse('{"__proto__": "a", "constructor": "b"}');
    const script =
      'return {kind = actionParams.__proto__ .. actionParams.constructor, x = tostring(actionParams.y)}';
    assert.deepEqual(executeResourceAction(rollout, script, parameters)[0]?.resource, {
      kind: 'ab',
      x: 'nil',
    });
  });

  it('a patch without a resource is an error', () => {
    // The original crashes here.
    assert.throws(() => executeResourceAction(rollout, "return {{operation = 'patch'}}"), {
      code: 'LUA_FAILED',
      message: 'the action returned an operation without a resource',
    });
  });
});

describe('lookup', () => {
  it('uses the group and the kind as key', () => {
    assert.equal(overrideKey(rollout), 'argoproj.io/Rollout');
    assert.equal(overrideKey({ apiVersion: 'v1', kind: 'Pod' }), 'Pod');
    assert.equal(overrideKey({}), '');
  });

  it('is not confused by names of object properties', () => {
    for (const kind of ['constructor', '__proto__', 'toString', '_', '_/_']) {
      const object = { apiVersion: 'v1', kind };
      assert.deepEqual(getHealthScript(object), { script: '', useOpenLibs: false });
      assert.deepEqual(getResourceActionDiscovery(object), []);
      assert.throws(() => getResourceAction(object, 'constructor'), {
        message: 'built-in script does not exist',
      });
    }
    assert.throws(() => getResourceAction(rollout, 'constructor'), {
      message: 'built-in script does not exist',
    });
  });

  it('finds, lists and runs a built-in action', () => {
    const actions = executeResourceActionDiscovery(rollout, getResourceActionDiscovery(rollout));
    assert.ok(actions.some(({ name }) => name === 'restart'));
    const [impacted] = executeResourceAction(rollout, getResourceAction(rollout, 'restart').actionLua);
    assert.equal(impacted?.operation, 'patch');
    assert.match(getString(impacted?.resource, 'spec', 'restartAt'), /^\d{4}-\d\d-\d\dT/);
  });

  it('merges custom actions with the built-in ones', () => {
    const actions = {
      'discovery.lua': "return {restart = {disabled = true}, extra = {displayName = 'Extra'}}",
      definitions: [{ name: 'restart', 'action.lua': 'return {}' }],
      mergeBuiltinActions: true,
    };
    const overrides = { 'argoproj.io/Rollout': { actions } };
    const list = executeResourceActionDiscovery(rollout, getResourceActionDiscovery(rollout, overrides));
    assert.deepEqual(
      list.filter(({ name }) => name === 'restart' || name === 'extra'),
      [
        { name: 'restart', disabled: true },
        { name: 'extra', displayName: 'Extra' },
      ],
    );
    assert.ok(list.some(({ name }) => name === 'abort'));
    assert.deepEqual(getResourceAction(rollout, 'restart', overrides), {
      name: 'restart',
      actionLua: 'return {}',
    });
    assert.notEqual(getResourceAction(rollout, 'abort', overrides).actionLua, '');
  });
});
