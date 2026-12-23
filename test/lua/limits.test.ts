/** Scripts that try to hang or exhaust the process, or to reach JavaScript objects. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LuaOptions } from '../../src/lua/engine.ts';
import { executeHealthLua, executeResourceAction } from '../../src/lua/index.ts';
import { runProgram } from './support.ts';

const TIME = /context deadline exceeded$/;
/** Which limit is hit first depends on the speed of the machine. */
const ANY = /(?:step limit|context deadline|memory limit|string length limit) exceeded$/;
const MEMORY = /memory limit exceeded$/;
const LENGTH = /string length limit exceeded$/;
const STACK = /stack overflow$/;
const LEVELS = /chunk has too many syntax levels\n$/;

const TIMEOUT = 100;
/** How long a script may run on after its deadline, on a busy machine. */
const TOLERANCE = 1500;

function run(script: string, options: LuaOptions = {}): string {
  const start = performance.now();
  const { result, error } = runProgram(
    { name: '', script, openLibs: true },
    {},
    { timeoutMs: TIMEOUT, ...options },
  );
  const elapsed = performance.now() - start;
  assert.ok(elapsed < TIMEOUT + TOLERANCE, `ran for ${elapsed} ms`);
  return error ?? JSON.stringify(result);
}

const LONG = 'local a, b = ("x"):rep(1e7) .. "a", ("x"):rep(1e7) .. "b"';

const HOSTILE: [name: string, script: string, outcome: RegExp][] = [
  ['while loop', 'while true do end', ANY],
  ['repeat loop', 'repeat until false', ANY],
  ['goto loop', '::a:: goto a', ANY],
  ['numeric for', 'for i = 1, math.huge do end', ANY],
  ['generic for', 'for x in function() return 1 end do end', ANY],
  ['tail calls', 'local function f() return f() end f()', ANY],
  ['pcall does not catch the deadline', 'while true do pcall(function() while true do end end) end', ANY],
  [
    'xpcall does not catch the deadline',
    'xpcall(function() while true do end end, function() return 1 end)',
    ANY,
  ],
  [
    'a coroutine does not catch the deadline',
    'coroutine.resume(coroutine.create(function() while true do end end))',
    ANY,
  ],
  [
    'loop in a metamethod',
    'local t = setmetatable({}, {__index = function() while true do end end}) return t.x',
    ANY,
  ],
  ['doubled string', 'local s = "x" while true do s = s .. s end', LENGTH],
  ['growing string', 'local s = "" while true do s = s .. "0123456789" end', ANY],
  ['string.rep', 'return ("x"):rep(1e10)', LENGTH],
  ['string.rep with a huge count', 'return ("x"):rep(2^53)', LENGTH],
  ['many long strings', 'local t = {} while true do t[#t + 1] = ("x"):rep(1e6) end', ANY],
  ['gsub with a long replacement', 'return ("x"):rep(1e6):gsub("x", ("y"):rep(1e6))', ANY],
  [
    'table.concat with a long separator',
    'local t = {} for i = 1, 1000 do t[i] = "" end return table.concat(t, ("x"):rep(1e6))',
    LENGTH,
  ],
  ['format with a huge width', 'while true do local s = string.format("%999999d", 1) end', ANY],
  ['growing array', 'local t = {} for i = 1, 1e9 do t[i] = i end', ANY],
  ['growing hash', 'local t = {} for i = 1, 1e9 do t["k" .. i] = i end', ANY],
  ['huge index', 'local t = {} t[67108863] = 1', MEMORY],
  ['insert far behind the end', 'table.insert({}, 60000000, 1)', MEMORY],
  ['insert at the front', 'local t = {} while true do table.insert(t, 1, 1) end', ANY],
  ['nested tables', 'local t = {} while true do t = {t} end', ANY],
  ['many closures', 'local t = {} while true do t[#t + 1] = function() return t end end', ANY],
  [
    'many coroutines',
    'local t = {} while true do t[#t + 1] = coroutine.wrap(function() coroutine.yield() end) t[#t]() end',
    ANY,
  ],
  ['unpack a huge range', 'return unpack({}, 1, 1e18)', /registry overflow$/],
  ['recursion', 'local function f() return 1 + f() end f()', STACK],
  [
    'recursion through a metamethod',
    'local t = setmetatable({}, {__index = function(t, k) return t[k + 1] end}) return t[1]',
    STACK,
  ],
  ['recursion through gsub', 'local function f(s) return (s:gsub(".", f)) end return f("abc")', STACK],
  [
    'recursion through table.sort',
    'local function f() table.sort({3, 2, 1}, function() f() return true end) end f()',
    STACK,
  ],
  ['recursion through coroutines', 'local function f() return coroutine.wrap(f)() end return f()', STACK],
  [
    'recursion through tostring',
    'local t t = setmetatable({}, {__tostring = function() return tostring(t) end}) return tostring(t)',
    STACK,
  ],
  ['exponential pattern', 'return ("a"):rep(1e5):find(("a*"):rep(20) .. "b")', ANY],
  ['pattern with several lazy items', 'return ("a"):rep(1e6):find(".-.-.-.-b")', ANY],
  ['balanced pattern', 'return ("("):rep(1e6):find("%b()")', ANY],
  ['back reference', 'return ("a"):rep(1e6):find("(a*)%1b")', /exceeded$|too complex$/],
  ['nested captures', 'return ("x"):find(("("):rep(1e5))', /pattern\/input too complex$/],
  ['long set', 'local p = "[" .. ("a-z"):rep(1e6) .. "]" while true do ("x"):find(p) end', ANY],
  ['comparing long strings', `${LONG} while true do if a == b then end end`, ANY],
  ['ordering long strings', `${LONG} while true do if a < b then end end`, ANY],
  ['long keys', 'local s, t = ("x"):rep(17000), {} for i = 1, 1e6 do t[s .. (100000 + i)] = 1 end', ANY],
  ['searching a long string', 'local s = ("x"):rep(1e7) while true do s:find("y", 1, true) end', ANY],
  [
    'iterating over removed keys',
    'local t = {} for i = 1, 1e4 do t["k" .. i] = 1 end for i = 1, 1e4 do t["k" .. i] = nil end while true do next(t) end',
    ANY,
  ],
  ['many dates', 'while true do os.date(("%c"):rep(100)) end', ANY],
  ['nested parentheses', `return ${'('.repeat(1e5)}1${')'.repeat(1e5)}`, LEVELS],
  ['nested tables in the source', `return ${'{'.repeat(1e5)}${'}'.repeat(1e5)}`, LEVELS],
  ['nested functions', 'return function() '.repeat(1e4) + 'end '.repeat(1e4), LEVELS],
  ['nested blocks', 'do '.repeat(1e5) + 'end '.repeat(1e5), LEVELS],
  ['long chain of operators', `return ${'1 + '.repeat(1e5)}1`, LEVELS],
  ['long chain of calls', `f${'()'.repeat(1e5)}`, LEVELS],
  ['many elseif branches', `if a then ${'elseif b then '.repeat(1e5)}end`, LEVELS],
  ['many local variables', 'local a\n'.repeat(1000), /too many local variables$/],
  ['nested source in loadstring', 'local f, e = loadstring("return " .. ("("):rep(1e6)) error(e, 0)', LEVELS],
  ['compiling in a loop', 'while true do loadstring("return 1") end', ANY],
];

describe('hostile scripts', () => {
  for (const [name, script, outcome] of HOSTILE) {
    it(name, () => {
      assert.match(run(script), outcome);
    });
  }

  it('the error tells the position', () => {
    assert.match(
      run('local a = 1\nwhile true do\n  a = a + 1\nend'),
      /^<string>:[234]: context deadline exceeded$/,
    );
  });

  it('a script can recover from a stack overflow', () => {
    const script = 'local function f() return 1 + f() end return pcall(f)';
    assert.equal(run(script), '[false,"<string>:1: stack overflow"]');
  });

  it('the result has a limit for nesting', () => {
    const script = 'local t = {} for i = 1, 5000 do t = {a = t} end return t';
    assert.throws(() => executeHealthLua({}, script), {
      code: 'LUA_FAILED',
      message: 'result is nested too deeply',
    });
  });
});

describe('limits', () => {
  it('uses the timeout of Argo CD by default', () => {
    const start = performance.now();
    assert.throws(() => executeHealthLua({}, 'while true do ; end'), { code: 'LUA_FAILED', message: ANY });
    assert.ok(performance.now() - start > 500);
  });

  it('can be set', () => {
    assert.match(run('for i = 1, 1e6 do end', { maxSteps: 1000 }), /step limit exceeded$/);
    assert.match(run('return ("x"):rep(2000)', { maxStringBytes: 1000 }), LENGTH);
    assert.match(run('for i = 1, 100 do local t = {} end', { maxMemoryBytes: 1000 }), MEMORY);
    assert.match(run('while true do end', { timeoutMs: 10 }), TIME);
  });

  it('apply to each run separately', () => {
    for (let i = 0; i < 20; i++) {
      assert.equal(run('return #("x"):rep(2e7)'), '[20000000]');
    }
  });

  it('survive a script that runs inside a print hook', () => {
    const inner: unknown[] = [];
    const print = (text: string): void => {
      inner.push(text, executeHealthLua({}, "return {status = 'Healthy'}"));
    };
    assert.match(run('print("a", 1) while true do end', { print, timeoutMs: 50 }), TIME);
    assert.deepEqual(inner, ['a\t1\n', { status: 'Healthy', message: '' }]);
  });

  it('an error of the print hook ends the script and keeps its cause', () => {
    const cause = new Error('closed');
    const print = (): void => {
      throw cause;
    };
    assert.throws(() => executeHealthLua({}, 'pcall(print, 1)', { print }), { code: 'LUA_FAILED', cause });
  });
});

describe('isolation', () => {
  it('no JavaScript property is visible', () => {
    const names = [
      'constructor',
      '__proto__',
      'toString',
      'hasOwnProperty',
      'valueOf',
      'length',
      'prototype',
    ];
    for (const name of names) {
      assert.equal(
        run(`return ({}).${name}, ({1}).${name}, obj.${name}, _G.${name}, ("x").${name}`),
        '[null,null,null,null,null]',
      );
    }
    assert.equal(run('return process, globalThis, Function, eval, Object'), '[null,null,null,null,null]');
  });

  it('such names are ordinary keys', () => {
    const script = `
      local t = {}
      t.__proto__ = {x = 1}
      t.constructor = 2
      local n = 0
      for k in pairs(t) do n = n + 1 end
      return t.x, t.__proto__.x, t.constructor, n`;
    assert.equal(run(script), '[null,1,2,2]');
  });

  it('such keys survive the conversion', () => {
    const object = JSON.parse(
      '{"kind":"A","__proto__":{"x":1},"constructor":{"y":2},"spec":{"__proto__":{}}}',
    );
    const [impacted] = executeResourceAction(object, 'obj.__proto__.z = 3 obj.toString = {} return obj');
    const text = JSON.stringify(impacted?.resource);
    assert.equal(
      text,
      '{"kind":"A","__proto__":{"x":1,"z":3},"constructor":{"y":2},"spec":{"__proto__":{}},"toString":[]}',
    );
    assert.equal(({} as Record<string, unknown>).x, undefined);
    assert.equal(Object.getPrototypeOf(impacted?.resource), Object.prototype);
  });

  it('scripts share nothing', () => {
    run('string.upper = nil table.insert = nil x = 1 getmetatable("").__index = nil');
    assert.equal(run('return ("x"):upper(), type(table.insert), x'), '["X","function",null]');
  });

  it('functions that would reach the host fail', () => {
    for (const call of [
      'os.execute("ls")',
      'os.exit()',
      'os.remove("x")',
      'os.rename("x", "y")',
      'io.open("x")',
    ]) {
      assert.match(run(`return ${call}`), /is not available in the sandbox$/, call);
    }
    assert.equal(run('return os.getenv("PATH")'), '[null]');
    assert.match(run('return dofile("/etc/passwd")'), /passwd/);
    assert.match(run('return require("fs")'), /module fs not found/);
  });
});
