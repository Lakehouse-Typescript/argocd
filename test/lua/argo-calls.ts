/**
 * Calls of Argo CD's Lua functions with unusual scripts and overrides. The answers of the original are recorded in
 * `test/fixtures/lua/calls.json.gz`.
 */

import type { JsonObject } from '../../src/json/index.ts';
import type { ResourceOverrides } from '../../src/lua/index.ts';
import type { ArgoCall } from './support.ts';

const object: JsonObject = {
  apiVersion: 'v1',
  kind: 'A',
  metadata: { name: 'x' },
  spec: {},
  list: [],
  text: '<é>',
};

const HEALTH: Record<string, string> = {
  'complete status': "return {status='Healthy', message='x', deletionMessage='y'}",
  'message with other bytes': "return {status='Healthy', message=obj.text .. '\\255'}",
  'nothing returned': 'local x = 1',
  'nil returned': 'return nil',
  'several values: the last one counts': "return {status='Healthy'}, 5",
  'several values: the last one is nil': 'return 5, nil',
  'number returned': 'return 1',
  'string returned': 'return "Healthy"',
  'function returned': 'return print',
  'userdata returned': 'return newproxy()',
  'empty table': 'return {}',
  'array returned': 'return {1, 2}',
  'unknown status': "return {status='Fine', message='x'}",
  'no status': "return {message='x'}",
  'numeric status': 'return {status=1}',
  'numeric message': "return {status='Healthy', message=1}",
  'unknown field with any type': "return {status='Healthy', x={1, {a=true}}}",
  'field names ignore case': "return {STATUS='Healthy', Message='x', deletionmessage='z'}",
  'field names in several cases': "return {STATUS='Healthy', status='Degraded', Status='Missing'}",
  'recursive table': "local t = {} t.status = 'Healthy' t.x = {} t.x.y = t return t",
  'table used twice': "local a = {1} return {status='Healthy', x=a, y=a}",
  'empty table used twice': "local a = {} return {status='Healthy', x=a, y=a}",
  'function in a field': "return {status='Healthy', x=print}",
  NaN: "return {status='Healthy', x=0/0}",
  infinity: "return {status='Healthy', x={{a=1/0}}}",
  'sparse array': "return {status='Healthy', x={[1]=1, [3]=2}}",
  'array with a hole': "return {status='Healthy', x={1, nil, 3}}",
  'array and object mixed': "return {status='Healthy', x={1, a=2}}",
  'object and array mixed': "return {status='Healthy', x={a=2, [1]=3}}",
  'boolean key': "return {status='Healthy', x={[true]=2}}",
  'key 0': "return {status='Healthy', x={[0]=2}}",
  'keys a and 0': "return {status='Healthy', x={a=1, [0]=2}}",
  'fractional key': "return {status='Healthy', x={[1.5]=2}}",
  'removed last item': "local x = {1, 2, 3} x[3] = nil return {status='Healthy', x=x}",
  'removed only item': "local x = {1} x[1] = nil return {status='Healthy', x=x}",
  'removed key': "local x = {a=1} x.a = nil return {status='Healthy', x=x}",
  'length metamethod': "return {status='Healthy', x=setmetatable({1, 2}, {__len=function() return 0 end})}",
  'syntax error': 'return {',
  'runtime error': 'return obj.a.b.c',
  'error with a table': "error({status='Healthy'})",
  'error in a function': "local function f() error('x') end f()",
  'missing library': "return string.find('a', 'a')",
};

const ACTIONS: Record<string, string> = {
  'changed object': "obj.metadata.name = 'y' return obj",
  'numbers and empty values': 'obj.a = 1.5 obj.b = 2^60 obj.c = 1e30 obj.d = -0 obj.spec.e = {} return obj',
  'emptied fields': 'obj.metadata = {} obj.list = {} obj.text = {} return obj',
  'object without kind': 'return {a=1}',
  'object with a numeric kind': 'return {kind=5}',
  'object with an empty kind': "return {kind=''}",
  'object with a table as kind': 'return {kind={}}',
  'list object': "return {kind='A', items={{kind='B'}}}",
  'number returned': 'return 5',
  'nothing returned': 'return',
  'nothing to do': 'return {}',
  'list of numbers': 'return {1, 2}',
  'list with an empty table': 'return {{}}',
  'create and patch':
    "return {{operation='create', resource={kind='A', spec={}}}, {operation='patch', resource={kind='A', spec={}}}}",
  'no operation': "return {{resource={kind='A', spec={}}}}",
  'unknown operation': "return {{operation='delete', resource={kind='A'}}}",
  'numeric operation': "return {{operation=5, resource={kind='A'}}}",
  'table as operation': "return {{operation={}, resource={kind='A'}}}",
  'unknown operation before a bad resource':
    "return {{operation='x', resource=1}, {operation='create', resource=1}}",
  'resource without kind': "return {{operation='create', resource={a='<b>&'}}}",
  'empty resource': "return {{operation='create', resource={}}}",
  'string as resource': "return {{operation='create', resource='x'}}",
  'number as resource': "return {{operation='create', resource=5}}",
  'boolean as resource': "return {{operation='create', resource=true}}",
  'field names ignore case': "return {{Operation='patch', RESOURCE={kind='A'}, junk=1}}",
  parameters:
    'obj.spec.a = actionParams.a obj.spec.b = actionParams["b"] obj.spec.c = actionParams.c return obj',
  'runtime error': "error('not possible')",
  'error without position': "error('not possible', 0)",
};

/** An object with empty objects and arrays in several places, which Lua cannot tell apart. */
const nested: JsonObject = {
  kind: 'A',
  spec: {
    resources: {},
    ports: [],
    updated: { something: true },
    containers: [
      { name: 'a', test: {}, list: [{ name: 'b', test: {}, ports: [] }] },
      { name: 'c', test: {}, list: [{ name: 'd', test: {} }] },
    ],
    pairs: [[{}, { a: {} }], []],
    empty: [{}, {}],
  },
};

const REPAIRS: Record<string, string> = {
  unchanged: 'return obj',
  'as a patch': "return {{operation='patch', resource=obj}}",
  'as a new object': "return {{operation='create', resource=obj}}",
  'emptied object': 'obj.spec.updated = {} return obj',
  'item added': "table.insert(obj.spec.containers, {name='e', list={}, test={x=true}, other={}}) return obj",
  'last item removed': 'table.remove(obj.spec.containers) return obj',
  'first item removed': 'table.remove(obj.spec.containers, 1) return obj',
  'object replaced by an array': "obj.spec.updated = {'x'} obj.spec.ports = {a={}} return obj",
};

const DISCOVERIES: Record<string, string[]> = {
  'no script': [],
  'number returned': ['return 1'],
  'nothing returned': ['return'],
  'no action': ['return {}'],
  'several actions': ['return {b={disabled=true}, a={}, c={disabled=false}}'],
  'all fields': ["return {b={name='q', disabled=true, params={{name='x'}}, iconClass='i', displayName='d'}}"],
  'field names ignore case': ["return {b={Name='q', DISABLED=true, iconclass='i'}}"],
  'first script wins': ['return {b={}}', 'return {b={disabled=true}, c={disabled=true}}'],
  'empty result between others': ['return {b={}}', 'return {}', 'return {c={}}'],
  'array returned': ['return {1, 2}'],
  'array as action': ['return {b={1}}'],
  'number as action': ['return {b=1}'],
  'string as action': ["return {b='x'}"],
  'boolean as action': ['return {b=true}'],
  'function as field': ['return {b={x=print}}'],
  'numeric name': ['return {z={name=5}}'],
  'string as disabled': ["return {c={disabled='x'}}"],
  'number as disabled': ['return {c={disabled=1}}'],
  'numeric icon': ['return {b={iconClass=1}}'],
  'numeric display name': ['return {b={displayName=1}}'],
  'no parameters': ['return {b={params={}}}'],
  'parameter with more fields': ["return {b={params={{name='a', value='b', type='c', default='d'}}}}"],
  'parameter without name': ["return {b={params={{type='c'}, {}}}}"],
  'numeric parameter name': ['return {b={params={{name=5}}}}'],
  'number as parameter': ['return {b={params={1}}}'],
  'string as parameters': ["return {b={params='x'}}"],
};

const byKind = (group: string, kind: string): JsonObject => ({
  apiVersion: group === '' ? 'v1' : `${group}/v1`,
  kind,
  metadata: { name: 'x' },
});
const custom = "return {status='Healthy', message='custom'}";
const usesLibraries = "return {status='Healthy', message=string.upper('x')}";
const discovery = 'return {custom={}}';
const definitions = [{ name: 'custom', 'action.lua': 'return obj' }];

const LOOKUPS: Record<string, [JsonObject, ResourceOverrides]> = {
  'no script': [byKind('example.com', 'Thing'), {}],
  'built-in': [byKind('argoproj.io', 'Rollout'), {}],
  'built-in with a wildcard': [byKind('ec2.aws.crossplane.io', 'Instance'), {}],
  'built-in wildcard does not cover the group itself': [byKind('crossplane.io', 'Instance'), {}],
  'built-in script of a more specific group': [byKind('pubsub.cnrm.cloud.google.com', 'PubSubTopic'), {}],
  'override of a core kind': [byKind('', 'ServiceAccount'), { ServiceAccount: { healthLua: custom } }],
  'override with libraries': [byKind('', 'Pod'), { Pod: { healthLua: usesLibraries, useOpenLibs: true } }],
  'override without libraries': [byKind('', 'Pod'), { Pod: { healthLua: usesLibraries } }],
  'override of a built-in kind': [
    byKind('argoproj.io', 'Rollout'),
    { 'argoproj.io/Rollout': { healthLua: custom, actions: { 'discovery.lua': discovery, definitions } } },
  ],
  'merged actions': [
    byKind('argoproj.io', 'Rollout'),
    {
      'argoproj.io/Rollout': {
        actions: { 'discovery.lua': discovery, definitions, mergeBuiltinActions: true },
      },
    },
  ],
  'merged actions without built-in ones': [
    byKind('example.com', 'Thing'),
    {
      'example.com/Thing': {
        actions: { 'discovery.lua': discovery, definitions, mergeBuiltinActions: true },
      },
    },
  ],
  'actions without discovery': [
    byKind('argoproj.io', 'Rollout'),
    { 'argoproj.io/Rollout': { actions: { definitions } } },
  ],
  'empty override': [byKind('argoproj.io', 'Rollout'), { 'argoproj.io/Rollout': { healthLua: '' } }],
  'wildcard kind': [byKind('argoproj.io', 'Rollout'), { 'argoproj.io/*': { healthLua: custom } }],
  'wildcard group': [byKind('argoproj.io', 'Rollout'), { '*.io/Rollout': { healthLua: custom } }],
  'wildcard group and kind': [
    byKind('a.b.io', 'C'),
    { '*.b.io/*': { healthLua: custom, useOpenLibs: true } },
  ],
  'wildcard over the slash': [byKind('a.b.io', 'C'), { 'a*': { healthLua: custom } }],
  'wildcard for everything but core kinds': [byKind('', 'Pod'), { '*/*': { healthLua: custom } }],
  'wildcard for everything': [byKind('', 'Pod'), { '*': { healthLua: custom } }],
  'wildcard without a script': [
    byKind('a.b.io', 'C'),
    { '*.b.io/*': { healthLua: '' }, '*.io*': { healthLua: custom } },
  ],
  'wildcards do not apply to actions': [
    byKind('a.b.io', 'C'),
    { '*/*': { actions: { 'discovery.lua': discovery, definitions } } },
  ],
  'invalid wildcard': [byKind('a.b.io', 'C'), { '[': { healthLua: custom } }],
  'exact key before wildcard': [
    byKind('a.b.io', 'C'),
    { '*/*': { healthLua: usesLibraries }, 'a.b.io/C': { healthLua: custom } },
  ],
};

const KINDS = ['resourceHealth', 'healthScript', 'discoveryScripts'] as const;

export const ARGO_CALLS: ArgoCall[] = [
  ...Object.entries(HEALTH).map(
    ([name, script]): ArgoCall => ({ name: `health: ${name}`, kind: 'health', object, script }),
  ),
  ...Object.entries(ACTIONS).map(
    ([name, script]): ArgoCall => ({
      name: `action: ${name}`,
      kind: 'action',
      object,
      script,
      parameters: { a: '1', b: 'é' },
    }),
  ),
  ...Object.entries(REPAIRS).map(
    ([name, script]): ArgoCall => ({ name: `empty values: ${name}`, kind: 'action', object: nested, script }),
  ),
  ...Object.entries(DISCOVERIES).map(
    ([name, scripts]): ArgoCall => ({ name: `discovery: ${name}`, kind: 'discovery', object, scripts }),
  ),
  ...Object.entries(LOOKUPS).flatMap(([name, [target, overrides]]): ArgoCall[] => [
    ...KINDS.map((kind): ArgoCall => ({ name: `${kind}: ${name}`, kind, object: target, overrides })),
    ...['custom', 'resume', 'missing'].map(
      (action): ArgoCall => ({
        name: `actionScript: ${name}, ${action}`,
        kind: 'actionScript',
        object: target,
        overrides,
        action,
      }),
    ),
  ]),
];
