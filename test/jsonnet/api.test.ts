import assert from 'node:assert/strict';
import test from 'node:test';
import { ArgoError } from '../../src/errors.ts';
import {
  evaluateJsonnet,
  evaluateJsonnetFile,
  evaluateJsonnetFileValue,
  evaluateJsonnetMulti,
  evaluateJsonnetStream,
  evaluateJsonnetValue,
  JsonnetError,
  type JsonnetImporter,
  type JsonnetOptions,
  memoryImporter,
} from '../../src/jsonnet/index.ts';

function failure(run: () => unknown): JsonnetError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof JsonnetError, String(error));
    assert.equal(error.code, 'JSONNET_FAILED');
    return error;
  }
  assert.fail('no error');
}

const value = (snippet: string, options?: JsonnetOptions): unknown =>
  evaluateJsonnetValue('main.jsonnet', snippet, options);

test('renders JSON like the jsonnet command', () => {
  const snippet = '{ b: [1, 2.5, []], a: { "é": "\\u0001\\"" }, c:: 1, d: {} }';
  const expected = `{
   "a": {
      "é": "\\u0001\\""
   },
   "b": [
      1,
      2.5,
      [ ]
   ],
   "d": { }
}
`;
  assert.equal(evaluateJsonnet('main.jsonnet', snippet), expected);
  assert.equal(evaluateJsonnet('main.jsonnet', snippet, { trailingNewline: false }), expected.trimEnd());
});

test('returns strings as they are when asked to', () => {
  assert.equal(evaluateJsonnet('x', '"a\\n" + "b"', { stringOutput: true }), 'a\nb\n');
  assert.equal(evaluateJsonnet('x', '"a"', { stringOutput: true, trailingNewline: false }), 'a');
  const { reason } = failure(() => evaluateJsonnet('x', '{}', { stringOutput: true }));
  assert.equal(reason, 'expected string result, got: object');
});

test('returns plain values', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(value('{ a: [1, null, "x", true], b: { c: 0.1 } }'))), {
    a: [1, null, 'x', true],
    b: { c: 0.1 },
  });
  assert.equal(value('0.1 + 0.2'), 0.1 + 0.2);
  assert.equal(value('null'), null);
  assert.equal(value('"\\ud83d\\ude00"'), '😀');
});

test('passes external variables', () => {
  const options = {
    extStr: { env: 'prod', both: 'text' },
    extCode: new Map([
      ['replicas', '1 + 2'],
      ['both', '"code"'],
      ['derived', '{ env: std.extVar("env") }'],
    ]),
  };
  assert.deepEqual(value('[std.extVar(x) for x in ["env", "replicas", "both"]]', options), [
    'prod',
    3,
    'code',
  ]);
  assert.equal(value('std.extVar("derived").env', options), 'prod');
  const { reason, frames } = failure(() => value('{ a: std.extVar("x") }.a'));
  assert.equal(reason, 'Undefined external variable: x');
  assert.deepEqual(frames[0], { location: 'main.jsonnet:1:6-21', context: '' });
});

test('passes top-level arguments to functions only', () => {
  const options = { tlaStr: { name: 'web' }, tlaCode: { count: '1 + 1' } };
  assert.deepEqual(value('function(name, count, extra=5) [name, count, extra]', options), ['web', 2, 5]);
  assert.equal(value('"not a function"', options), 'not a function');
  assert.equal(
    failure(() => value('function(name) name', options)).reason,
    'function has no parameter count',
  );
  assert.equal(failure(() => value('function(name) name')).reason, 'Missing argument: name');
  assert.match(
    failure(() => value('function(a) a', { tlaCode: { a: '1 +' } })).message,
    /^<top-level-arg:a>:1:4/,
  );
});

test('names of variables are never looked up on prototypes', () => {
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(
      failure(() => value(`std.extVar("${name}")`)).reason,
      `Undefined external variable: ${name}`,
    );
    assert.equal(failure(() => value(`{}.${name}`)).reason, `Field does not exist: ${name}`);
    assert.equal(value(`std.native("${name}")`), null);
    assert.equal(value(`std.objectHas({}, "${name}")`), false);
  }
});

test('special field names are ordinary data', () => {
  const snippet = '{ ["__proto__"]: { polluted: true }, constructor: 1, toString: 2, hasOwnProperty: 3 }';
  const result = value(snippet) as Record<string, unknown>;
  assert.deepEqual(Object.keys(result).sort(), ['__proto__', 'constructor', 'hasOwnProperty', 'toString']);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(
    JSON.stringify(Object.getOwnPropertyDescriptor(result, '__proto__')?.value),
    '{"polluted":true}',
  );
  assert.deepEqual(JSON.parse(evaluateJsonnet('x', snippet)), JSON.parse(JSON.stringify(result)));
  const parsed = value(`std.parseJson('{"__proto__": {"x": 1}}')`) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ['__proto__']);
  assert.equal(value(`std.parseYaml('__proto__: {x: 1}').__proto__.x`), 1);
});

test('calls native functions with plain values', () => {
  const calls: unknown[][] = [];
  const options: JsonnetOptions = {
    nativeFunctions: [
      {
        name: 'join',
        parameters: ['parts', 'separator'],
        call: (...args) => {
          calls.push(args);
          return { joined: (args[0] as string[]).join(args[1] as string), none: null };
        },
      },
      {
        name: 'broken',
        parameters: [],
        call: () => {
          throw new Error('out of order');
        },
      },
      { name: 'odd', parameters: [], call: () => new Date(0) },
    ],
  };
  assert.deepEqual(value('std.native("join")(["a", "b"], separator="-").joined', options), 'a-b');
  assert.deepEqual(calls, [[['a', 'b'], '-']]);
  assert.equal(failure(() => value('std.native("broken")()', options)).reason, 'out of order');
  assert.equal(failure(() => value('std.native("odd")()', options)).kind, 'runtime');
  assert.equal(value('std.native("missing")', options), null);
});

test('sends trace messages to the caller', () => {
  const messages: string[] = [];
  const trace = (message: string): void => {
    messages.push(message);
  };
  assert.equal(value('local x = 1;\nstd.trace("here", x) + 1', { trace }), 2);
  assert.deepEqual(messages, ['TRACE: main.jsonnet:2 here']);
});

test('returns several documents', () => {
  const documents = evaluateJsonnetMulti('x', '{ "b.json": [1], "a.txt": "t" }');
  assert.deepEqual([...documents].sort(), [
    ['a.txt', '"t"\n'],
    ['b.json', '[\n   1\n]\n'],
  ]);
  assert.deepEqual([...evaluateJsonnetMulti('x', '{ a: "t" }', { stringOutput: true })], [['a', 't\n']]);
  assert.match(
    failure(() => evaluateJsonnetMulti('x', '[1]')).reason,
    /^multi mode: top-level object was a array/,
  );
  assert.match(
    failure(() => evaluateJsonnetMulti('x', '{ a: 1 }', { stringOutput: true })).reason,
    /key a has a value of type float64, should be a string$/,
  );
  assert.deepEqual(evaluateJsonnetStream('x', '[1, { a: 2 }]'), ['1\n', '{\n   "a": 2\n}\n']);
  assert.match(
    failure(() => evaluateJsonnetStream('x', '{}')).reason,
    /^stream mode: top-level object was a object/,
  );
});

test('imports go through the importer', () => {
  const files = new Map<string, string | Uint8Array>([
    ['main.jsonnet', 'function(env="dev") (import "lib.libsonnet") + { env: env }'],
    ['lib.libsonnet', '{ text: importstr "data.txt", bytes: importbin "data.txt", file: std.thisFile }'],
    ['data.txt', new Uint8Array([0xc3, 0xa4])],
  ]);
  const importer = memoryImporter(files);
  assert.deepEqual(
    { ...(evaluateJsonnetFileValue('main.jsonnet', { importer }) as object) },
    { bytes: [195, 164], env: 'dev', file: 'lib.libsonnet', text: 'ä' },
  );
  assert.match(evaluateJsonnetFile('main.jsonnet', { importer, tlaStr: { env: 'prod' } }), /"env": "prod"/);
  assert.equal(
    failure(() => evaluateJsonnetFile('missing.jsonnet', { importer })).message.split('\n')[0],
    'RUNTIME ERROR: import not available missing.jsonnet',
  );
  assert.equal(failure(() => value('import "x"')).kind, 'runtime');
});

test('code in variables is not next to any file', () => {
  const history: string[] = [];
  const importer: JsonnetImporter = {
    load(from, requested) {
      history.push(`${from}>${requested}`);
      return { path: requested, data: '2 + 2' };
    },
  };
  assert.equal(value('std.extVar("a")', { importer, extCode: { a: "import 'x'" } }), 4);
  assert.equal(value('function(a) a', { importer, tlaCode: { a: "import 'x'" } }), 4);
  assert.deepEqual(history, ['>x', '>x']);
});

test('the names of files may contain quotes and escapes', () => {
  const files = new Map([
    ['true.jsonnet', 'true\n'],
    ['".jsonnet', '{}'],
    ["'.jsonnet", '[]'],
  ]);
  const snippet = `[import "\\u0074rue.jsonnet", importstr '\\u0074rue.jsonnet', import @""".jsonnet", import @'''.jsonnet']`;
  const result = evaluateJsonnet('x', snippet, { importer: memoryImporter(files) });
  assert.deepEqual(JSON.parse(result), [true, 'true\n', {}, []]);
});

test('every file is loaded and evaluated once', () => {
  const loaded: string[] = [];
  const messages: string[] = [];
  const importer: JsonnetImporter = {
    load(from, requested) {
      loaded.push(`${from}>${requested}`);
      return { path: requested, data: 'std.trace("evaluated", 5)' };
    },
  };
  const trace = (message: string): void => {
    messages.push(message);
  };
  assert.equal(value('(import "a") + (import "a") + (import "a")', { importer, trace }), 15);
  assert.deepEqual(loaded, ['main.jsonnet>a']);
  assert.equal(messages.length, 1);
});

test('errors have a kind, a reason, frames and a text', () => {
  const error = failure(() => value('local f(x) = error "bad " + x;\n{ a: { b: f(1) } }'));
  assert.equal(error.kind, 'runtime');
  assert.equal(error.reason, 'bad 1');
  assert.deepEqual(error.frames, [
    { location: 'main.jsonnet:1:14-30', context: 'function <f>' },
    { location: 'main.jsonnet:2:11-15', context: 'object <anonymous>' },
    { location: 'Field "b"', context: '' },
    { location: 'Field "a"', context: '' },
    { location: 'During manifestation', context: '' },
  ]);
  assert.ok(error.message.startsWith('RUNTIME ERROR: bad 1\n\tmain.jsonnet:1:14-30\tfunction <f>\n'));
  assert.match(error.format({ pretty: true }), /\n\nlocal f\(x\) = error "bad " \+ x;\n\n/);
  assert.match(error.format({ maxTrace: 2 }), /\n\t\.\.\.\n/);
  const syntax = failure(() => value('{ a: 1,\n  b 2 }'));
  assert.equal(syntax.kind, 'static');
  assert.ok(syntax.message.startsWith('main.jsonnet:2:5-6 '), syntax.message);
});

test('refuses contradictory options', () => {
  assert.throws(
    () => value('1', { importer: memoryImporter(new Map()), importRoot: '/' }),
    (error) => error instanceof ArgoError && error.code === 'INVALID_ARGUMENT',
  );
});

test('evaluations do not influence each other', () => {
  const options = { extStr: { a: '1' } };
  assert.equal(value('std.extVar("a")', options), '1');
  assert.equal(failure(() => value('std.extVar("a")')).reason, 'Undefined external variable: a');
  assert.equal(value('local std = { length: 5 }; std.length'), 5);
  assert.equal(value('std.length("abc")'), 3);
  assert.deepEqual(options, { extStr: { a: '1' } });
});
