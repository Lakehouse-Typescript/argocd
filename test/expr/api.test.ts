import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ArgoError } from '../../src/errors.ts';
import {
  compileExpr,
  DURATIONS,
  ExprError,
  type ExprErrorReason,
  GoDuration,
  GoLocation,
  GoTime,
  LAYOUTS,
} from '../../src/expr/index.ts';

type Env = Record<string, unknown>;

const evaluate = (source: string, env: Env = {}): unknown => compileExpr(source).evaluate(env);

/** Fails unless `action` throws an ExprError, which it returns. */
function failure(action: () => unknown): ExprError {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof ExprError, String(error));
    return error;
  }
  return assert.fail('no error');
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
};

describe('results', () => {
  test('are plain values', () => {
    assert.deepEqual(evaluate('{a: [1, 2.0, "x", nil, true], b: 1..3}'), {
      a: [1, 2, 'x', null, true],
      b: [1, 2, 3],
    });
    assert.deepEqual(evaluate('concat([], [])'), []);
    assert.equal(evaluate('missing'), null);
  });

  test('keep integers beyond 2^53 exact', () => {
    assert.equal(evaluate('9007199254740993'), 9_007_199_254_740_993n);
    assert.equal(evaluate('n + 1', { n: 9_007_199_254_740_992n }), 9_007_199_254_740_993n);
    assert.equal(evaluate('n - 1', { n: 9_007_199_254_740_992n }), 9_007_199_254_740_991);
    assert.equal(evaluate('9223372036854775807 + 1'), -(2n ** 63n));
  });

  test('are Maps when keys are not strings', () => {
    assert.deepEqual(
      evaluate('groupBy(1..3, # % 2 == 0)'),
      new Map([
        [false, [1, 3]],
        [true, [2]],
      ]),
    );
  });

  test('can be times, durations and functions', () => {
    assert.ok(evaluate('date("2024-02-29")') instanceof GoTime);
    assert.ok(evaluate('duration("1h")') instanceof GoDuration);
    const format = evaluate('date("2024-02-29").Format') as (layout: string) => string;
    assert.equal(format('Jan 2'), 'Feb 29');
  });

  test('share parts that expressions share', () => {
    const source = 'let a = [1]; let b = [a, a]; let c = [b, b]; [c, c]';
    const [first, second] = evaluate(source) as unknown[];
    assert.equal(first, second);
  });

  test('evaluateToString prints like %v', () => {
    const print = (source: string, env: Env = {}): string => compileExpr(source).evaluateToString(env);
    assert.equal(print('app.revision', { app: { revision: 'abc' } }), 'abc');
    assert.equal(print('app.missing', { app: {} }), '<nil>');
    assert.equal(print('[1, 2.0, 1e21, nil, {b: "x", a: true}]'), '[1 2 1e+21 <nil> map[a:true b:x]]');
    assert.equal(print('date("2024-02-29")'), '2024-02-29 00:00:00 +0000 UTC');
  });
});

describe('the environment', () => {
  const app = deepFreeze({ status: { phase: 'Succeeded', list: [3, 1, 2], object: { b: 1, a: [2] } } });

  test('is not changed', () => {
    const before = JSON.stringify(app);
    evaluate('sort(app.status.list); reverse(app.status.list); sortBy(app.status.list, #)', { app });
    evaluate('let app = {x: 1}; concat(app.x, [])'.replace('app.x', '[app.x]'), { app });
    assert.equal(JSON.stringify(app), before);
  });

  test('may be left out', () => {
    assert.equal(compileExpr('1 + 1').evaluate(), 2);
    assert.equal(compileExpr('len($env)').evaluate(), 0);
  });

  test('gives access to own properties of plain objects only', () => {
    const names = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__'];
    for (const name of names) {
      assert.equal(evaluate(name), null, name);
      assert.equal(evaluate(`app.${name}`, { app }), null, name);
      assert.equal(evaluate(`app["${name}"]`, { app }), null, name);
      assert.equal(evaluate(`get(app, "${name}")`, { app }), null, name);
      assert.equal(evaluate(`"${name}" in app`, { app }), false, name);
      failure(() => evaluate(`app.${name}()`, { app }));
      for (const value of ['"text"', '1', 'true', 'app.status.list', 'f', 'date("2024-02-29")', '1..2']) {
        failure(() => compileExpr(`(${value}).${name}`, { optimize: false }).evaluate({ app, f: () => 1 }));
      }
    }
    const own = JSON.parse('{"__proto__": {"x": 1}, "constructor": 2}') as Env;
    assert.equal(evaluate('app.__proto__.x + app.constructor', { app: own }), 3);
  });

  test('hides class instances', () => {
    class Secret {
      token = 'hunter2';
      reveal(): string {
        return this.token;
      }
    }
    const env = { secret: new Secret(), map: new Map([['a', 1]]), date: new Date(0) };
    for (const source of [
      'secret.token',
      'secret.reveal()',
      'secret["token"]',
      'map.get("a")',
      'date.getTime()',
    ]) {
      failure(() => evaluate(source, env));
    }
    assert.equal(compileExpr('secret').evaluateToString(env), '{}');
    assert.equal(evaluate('toJSON(secret)', env), '{}');
  });

  test('maps with odd keys stay maps', () => {
    const result = evaluate('{"__proto__": {"polluted": true}, "constructor": 1}') as Env;
    assert.deepEqual(Object.keys(result).sort(), ['__proto__', 'constructor']);
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
    assert.equal((result as { polluted?: boolean }).polluted, undefined);
    const parsed = evaluate(`fromJSON('{"__proto__": {"polluted": true}}')`) as Env;
    assert.deepEqual(Object.keys(parsed), ['__proto__']);
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  });
});

describe('functions of the environment', () => {
  test('get plain values', () => {
    const calls: unknown[][] = [];
    const f = (...args: unknown[]): unknown => {
      calls.push(args);
      return { answer: [42] };
    };
    assert.equal(evaluate('f(1, 2.0, [1..2], {a: 1}, nil, "x").answer[0]', { f }), 42);
    assert.deepEqual(calls, [[1, 2, [[1, 2]], { a: 1 }, null, 'x']]);
  });

  test('do not see the environment as `this`', () => {
    const repo = {
      secret: 1,
      self(this: unknown): unknown {
        return this ?? 'nothing';
      },
    };
    assert.equal(evaluate('repo.self()', { repo }), 'nothing');
  });

  test('can fail', () => {
    const cause = new Error('repository is gone');
    const fail = (): never => {
      throw cause;
    };
    const error = failure(() => evaluate('1 + fail()', { fail }));
    assert.equal(error.reason, 'runtime');
    assert.equal(error.detail, 'repository is gone');
    assert.equal(error.cause, cause);
    assert.equal(error.column, 5);
  });

  test('cannot be asynchronous', () => {
    assert.match(failure(() => evaluate('f()', { f: async () => 1 })).message, /promise/);
  });

  test('are only called when needed', () => {
    let count = 0;
    const f = (): boolean => {
      count++;
      return true;
    };
    evaluate('false and f(); true or f(); missing?.a(f()); 1 ?? f(); true ? 1 : f()', { f });
    // Arguments are evaluated before expr-lang finds out that there is nothing to call.
    assert.equal(count, 1);
  });
});

describe('errors', () => {
  const cases: [source: string, reason: ExprErrorReason, message: string, line: number, column: number][] = [
    ['1 +', 'syntax', 'unexpected token EOF (1:3)\n | 1 +\n | ..^', 1, 3],
    ['a\n  == [1', 'syntax', 'unexpected token EOF (2:7)\n |   == [1\n | ......^', 2, 7],
    [
      '"é" + 1',
      'type',
      'invalid operation: + (mismatched types string and int) (1:5)\n | "é" + 1\n | ....^',
      1,
      5,
    ],
    ['x.y.z', 'runtime', 'cannot fetch y from <nil> (1:3)\n | x.y.z\n | ..^', 1, 3],
    ['1..10000000', 'budget', 'memory budget exceeded (1:2)\n | 1..10000000\n | .^', 1, 2],
  ];
  for (const [source, reason, message, line, column] of cases) {
    test(JSON.stringify(source), () => {
      const error = failure(() => evaluate(source));
      assert.ok(error instanceof ArgoError);
      assert.equal(error.code, 'EXPRESSION_INVALID');
      assert.deepEqual(
        [error.reason, error.message, error.line, error.column],
        [reason, message, line, column],
      );
    });
  }

  test('of syntax and types come when compiling, others when running', () => {
    failure(() => compileExpr('(1'));
    failure(() => compileExpr('1 + "a"'));
    const program = compileExpr('a.b');
    failure(() => program.evaluate({}));
    assert.equal(program.evaluate({ a: { b: 1 } }), 1);
  });

  test('without the checker come when running', () => {
    const program = compileExpr('false and 1 + "a"', { optimize: false });
    assert.equal(program.evaluate(), false);
    assert.equal(failure(() => compileExpr('1 + "a"', { optimize: false }).evaluate()).reason, 'runtime');
  });
});

describe('options', () => {
  test('optimize: the rewrites decide corner cases as in expr-lang', () => {
    assert.equal(compileExpr('nil in ["a", ""]').evaluate(), true);
    assert.equal(compileExpr('nil in ["a", ""]', { optimize: false }).evaluate(), false);
  });

  test('now', () => {
    const now = (): Date => new Date('2024-02-29T12:00:00.250Z');
    const program = compileExpr('now().UTC().Format("15:04:05.000")');
    assert.equal(program.evaluate({}, { now }), '12:00:00.250');
    assert.equal(compileExpr('now(timezone("Asia/Tokyo")).Hour()').evaluate({}, { now }), 21);
  });

  test('a program can run again and inside of itself', () => {
    const program = compileExpr('let x = n; n == 0 ? [] : concat([x], again(n - 1), [x])');
    const again = (n: unknown): unknown => program.evaluate({ n, again });
    assert.deepEqual(program.evaluate({ n: 2, again }), [2, 1, 1, 2]);
    assert.deepEqual(program.evaluate({ n: 0, again }), []);
  });
});

describe('times', () => {
  // Like util/notification/expression/time of Argo CD.
  const time = {
    Now: () => GoTime.fromDate(new Date('2024-03-10T12:30:00Z')),
    Parse: (text: unknown) => GoTime.parse(LAYOUTS.RFC3339, String(text)),
    ...DURATIONS,
  };

  test('are in the local zone when their offset is the one in use there, as in Go', (t) => {
    const before = process.env['TZ'];
    t.after(() => {
      if (before === undefined) delete process.env['TZ'];
      else process.env['TZ'] = before;
    });
    process.env['TZ'] = 'America/New_York';
    const results = [
      ['string(date("2023-08-14T23:30:00-04:00"))', '2023-08-14 23:30:00 -0400 EDT'],
      ['string(date("2023-08-14T23:30:00-05:00"))', '2023-08-14 23:30:00 -0500 -0500'],
      ['string(date("2023-01-14T23:30:00-05:00"))', '2023-01-14 23:30:00 -0500 EST'],
      ['string(date("2023-01-14 23:30:00"))', '2023-01-14 23:30:00 +0000 UTC'],
      ['date("Mon, 14 Aug 2023 23:30:00 EDT").Unix()', 1692070200],
      ['date("Mon, 14 Aug 2023 23:30:00 CEST").Unix()', 1692055800],
    ] as const;
    for (const [source, expected] of results) {
      assert.equal(compileExpr(source).evaluate(), expected, source);
    }
  });
  const app = { status: { operationState: { startedAt: '2024-03-10T12:20:00Z' } } };

  test('compute with the trigger conditions of the documentation', () => {
    const age = 'time.Now().Sub(time.Parse(app.status.operationState.startedAt))';
    assert.equal(evaluate(`${age}.Minutes()`, { app, time }), 10);
    assert.equal(evaluate(`${age}.Minutes() >= 5`, { app, time }), true);
    assert.equal(evaluate(`${age} > 5 * time.Minute`, { app, time }), true);
    assert.equal(evaluate(`${age}.String()`, { app, time }), '10m0s');
  });

  test('expose methods of the list only', () => {
    const names = [
      'epochSeconds',
      'nanosecond',
      'location',
      'toDate',
      'toJSON',
      'civil',
      'MarshalJSON',
      'GobEncode',
    ];
    for (const name of names) {
      assert.match(failure(() => evaluate(`time.Now().${name}`, { time })).message, /cannot fetch/);
      failure(() => evaluate(`date("2024-02-29").${name}`));
    }
    failure(() => evaluate('duration("1h").nanoseconds'));
    failure(() => evaluate('timezone("UTC").zoneAt'));
  });

  test('methods check their arguments', () => {
    assert.match(
      failure(() => evaluate('time.Now().Add("1h")', { time })).message,
      /^reflect: Call using string as type time\.Duration/,
    );
    failure(() => evaluate('time.Now().AddDate(1)', { time }));
    failure(() => evaluate('time.Now().Sub({epochSeconds: 1})', { time }));
    failure(() => evaluate('date("2024-02-29").AddDate(9223372036854775807, 0, 0)'));
  });

  test('convert to and from JavaScript', () => {
    const now = new Date('2024-02-29T12:00:00.250Z');
    assert.equal(GoTime.fromDate(now).toDate().getTime(), now.getTime());
    assert.equal(JSON.stringify(GoTime.fromDate(now, GoLocation.UTC)), '"2024-02-29T12:00:00.25Z"');
    assert.equal(GoDuration.parse('1h1m1.5s').nanoseconds, 3_661_500_000_000n);
    assert.equal(GoTime.parse(LAYOUTS.RFC3339, '2024-02-29T12:00:00+01:00').Unix(), 1_709_204_400);
    assert.throws(() => GoTime.parse(LAYOUTS.RFC3339, 'nonsense'), /^Error: parsing time "nonsense"/);
    assert.throws(() => GoDuration.parse('1 parsec'), /time: unknown unit " parsec"/);
  });
});
