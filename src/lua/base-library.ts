/** The basic functions, `package` and `require`: a port of gopher-lua's `baselib.go` and `loadlib.go`. */

import { LuaSyntaxError } from './lexer.ts';
import { chargeSteps, chargeString } from './limits.ts';
import { toInt, toNumberWithBase } from './number.ts';
import { IPAIRS_NEXT, isTruthy, type LuaState, type LuaThread, MULTIPLE, PAIRS_NEXT } from './thread.ts';
import {
  type Builtin,
  builtinFunction,
  LuaFunction,
  LuaTable,
  LuaUserData,
  type LuaValue,
  typeName,
  valueToString,
} from './value.ts';

/** `tostring` with `__tostring`. */
export function toStringMeta(L: LuaThread, value: LuaValue): LuaValue {
  const handler = L.metaField(value, '__tostring');
  if (handler instanceof LuaFunction) {
    L.push(handler);
    L.push(value);
    L.call(1, 1);
    return L.pop();
  }
  return valueToString(value);
}

/** The metatable as `getmetatable` returns it. */
export function visibleMetatable(L: LuaThread, value: LuaValue): LuaValue {
  const metatable = L.metatable(value);
  return metatable?.getString('__metatable') ?? metatable;
}

export function setMetatable(L: LuaThread, value: LuaValue, metatable: LuaTable | undefined): void {
  if (value instanceof LuaTable || value instanceof LuaUserData) {
    value.metatable = metatable;
  } else if (metatable === undefined) {
    L.state.typeMetatables.delete(typeName(value));
  } else {
    L.state.typeMetatables.set(typeName(value), metatable);
  }
}

/** Raises the error for an argument that may have several types. */
export function checkTypes(L: LuaThread, n: number, ...types: string[]): void {
  const actual = typeName(L.arg(n));
  if (!types.includes(actual)) {
    throw L.argError(n, `${types.join(' or ')} expected, got ${actual}`);
  }
}

function load(L: LuaThread, source: string, name: string): number {
  try {
    L.push(L.load(source, name));
    return 1;
  } catch (error) {
    if (error instanceof LuaSyntaxError) {
      L.push(undefined);
      L.push(error.message);
      return 2;
    }
    throw error;
  }
}

/** The function whose environment a level number refers to, or undefined for the global one. */
function functionAtLevel(L: LuaThread, level: number): LuaFunction | undefined {
  const fn = L.callerAt(level);
  return fn === undefined || fn.proto === null ? undefined : fn;
}

const FUNCTIONS: Record<string, Builtin> = {
  assert(L) {
    if (!isTruthy(L.arg(1))) {
      throw L.error(L.optString(2, 'assertion failed!'));
    }
    return L.argCount;
  },
  collectgarbage: () => 0,
  dofile(L) {
    const name = L.arg(1);
    if (name === undefined || name === '') {
      return 0;
    }
    throw L.errorValue(`open ${valueToString(name)}: no such file or directory`);
  },
  error(L) {
    const value = L.checkAny(1);
    const level = L.optInt(2, 1);
    throw typeof value === 'string' ? L.error(value, level) : L.errorValue(value);
  },
  getfenv(L) {
    const target = L.argCount === 0 ? 1 : L.arg(1);
    let env: LuaTable | null | undefined;
    if (target instanceof LuaFunction) {
      env = target.env;
    } else if (typeof target === 'number') {
      const level = toInt(target);
      env = level <= 0 ? L.env : functionAtLevel(L, level)?.env;
    }
    L.push(env ?? L.state.globals);
    return 1;
  },
  getmetatable(L) {
    L.push(visibleMetatable(L, L.checkAny(1)));
    return 1;
  },
  ipairs(L) {
    const table = L.checkTable(1);
    L.push(IPAIRS_NEXT);
    L.push(table);
    L.push(0);
    return 3;
  },
  load(L) {
    const reader = L.checkFunction(1);
    const name = L.optString(2, '?');
    let source = '';
    for (;;) {
      L.push(reader);
      L.call(0, 1);
      const part = L.pop();
      if (part === undefined || part === '') {
        break;
      }
      if (typeof part !== 'string' && typeof part !== 'number') {
        L.push(undefined);
        L.push('reader function must return a string');
        return 2;
      }
      source += valueToString(part);
      chargeString(source.length);
    }
    return load(L, source, name);
  },
  loadfile(L) {
    if (L.argCount < 1) {
      return load(L, '', '<stdin>');
    }
    const name = L.checkString(1);
    L.push(undefined);
    L.push(`can not open file: ${name}`);
    return 2;
  },
  loadstring: (L) => load(L, L.checkString(1), L.optString(2, '<string>')),
  module: createModule,
  newproxy(L) {
    const proxy = new LuaUserData(undefined);
    const like = L.arg(1);
    if (like === true) {
      proxy.metatable = new LuaTable();
    } else if (like instanceof LuaUserData) {
      proxy.metatable = like.metatable;
    }
    L.push(proxy);
    return 1;
  },
  next(L) {
    const table = L.checkTable(1);
    const position = table.nextPosition(table.positionOf(L.arg(2)));
    if (position < 0) {
      L.push(undefined);
      return 1;
    }
    L.push(table.keyAt(position));
    L.push(table.valueAt(position));
    return 2;
  },
  pairs(L) {
    const table = L.checkTable(1);
    L.push(PAIRS_NEXT);
    L.push(table);
    L.push(undefined);
    return 3;
  },
  pcall(L) {
    const callee = L.checkAny(1);
    if (!(callee instanceof LuaFunction) && !(L.metaField(callee, '__call') instanceof LuaFunction)) {
      L.push(false);
      L.push(`attempt to call a ${typeName(callee)} value`);
      return 2;
    }
    return protectedCall(L, L.argCount - 1, null);
  },
  print(L) {
    const { print } = L.state;
    const parts: string[] = [];
    for (let i = 1; i <= L.argCount; i++) {
      parts.push(valueToString(toStringMeta(L, L.arg(i))));
    }
    print?.(`${parts.join('\t')}\n`);
    return 0;
  },
  rawequal(L) {
    const left = L.checkAny(1);
    if (typeof left === 'string') {
      chargeSteps(left.length >> 3);
    }
    L.push(left === L.checkAny(2));
    return 1;
  },
  rawget(L) {
    L.push(L.checkTable(1).get(L.checkAny(2)));
    return 1;
  },
  rawset(L) {
    L.rawSet(L.checkTable(1), L.checkAny(2), L.checkAny(3));
    return 0;
  },
  require: requireModule,
  select(L) {
    checkTypes(L, 1, 'number', 'string');
    const selector = L.arg(1);
    const count = L.argCount;
    if (typeof selector !== 'number') {
      if (selector !== '#') {
        throw L.argError(1, `invalid string '${valueToString(selector)}'`);
      }
      L.push(count - 1);
      return 1;
    }
    let index = toInt(selector);
    if (index < 0) {
      index += count;
    } else if (index > count) {
      index = count;
    }
    if (index < 1) {
      throw L.argError(1, 'index out of range');
    }
    return count - index;
  },
  setfenv(L) {
    const target = L.argCount === 0 ? 1 : L.arg(1);
    const env = L.checkTable(2);
    let fn: LuaFunction | undefined;
    if (target instanceof LuaFunction) {
      fn = target.proto === null ? undefined : target;
    } else if (typeof target === 'number') {
      const level = toInt(target);
      if (level <= 0) {
        L.env = env;
        return 0;
      }
      fn = functionAtLevel(L, level);
    }
    if (fn === undefined) {
      throw L.error('cannot change the environment of given object');
    }
    fn.env = env;
    L.push(fn);
    return 1;
  },
  setmetatable(L) {
    checkTypes(L, 2, 'nil', 'table');
    const value = L.arg(1);
    if (value === undefined) {
      throw L.error('cannot set metatable to a nil object.');
    }
    if (L.metatable(value)?.getString('__metatable') !== undefined) {
      throw L.error('cannot change a protected metatable');
    }
    setMetatable(L, value, L.arg(2) as LuaTable | undefined);
    L.push(value);
    return 1;
  },
  tonumber(L) {
    const base = L.optInt(2, 10);
    const value = L.checkAny(1);
    if (typeof value === 'number') {
      L.push(value);
    } else if (typeof value === 'string') {
      L.push(toNumberWithBase(value, L.arg(2) === undefined ? undefined : base));
    } else {
      L.push(undefined);
    }
    return 1;
  },
  tostring(L) {
    L.push(toStringMeta(L, L.checkAny(1)));
    return 1;
  },
  type(L) {
    L.push(typeName(L.checkAny(1)));
    return 1;
  },
  unpack(L) {
    const table = L.checkTable(1);
    const start = L.optInt(2, 1);
    const end = L.optInt(3, table.length());
    if (end < start) {
      return 0;
    }
    L.reserve(end - start + 1);
    for (let i = start; i <= end; i++) {
      L.push(table.getIndex(i));
    }
    return end - start + 1;
  },
  xpcall(L) {
    const fn = L.checkFunction(1);
    const handler = L.checkFunction(2);
    L.push(fn);
    return protectedCall(L, 0, handler);
  },
  _printregs: () => 0,
};

/** Calls the function below the topmost arguments and returns `true` and its results, or `false` and the error. */
function protectedCall(L: LuaThread, argCount: number, handler: LuaFunction | null): number {
  const base = L.top - argCount - 1;
  const failure = L.protectedCall(argCount, MULTIPLE, handler, base + 1);
  if (failure !== null) {
    L.push(false);
    L.push(failure.value);
    return 2;
  }
  L.registers[base] = true;
  return L.top - base;
}

/** Finds or creates the table that a dotted name refers to. Returns undefined if a part is not a table. */
function findTable(root: LuaTable, name: string): LuaTable | undefined {
  let table = root;
  for (const part of name.split('.')) {
    const next = table.getString(part);
    if (next === undefined) {
      const created = new LuaTable();
      table.setString(part, created);
      table = created;
    } else if (next instanceof LuaTable) {
      table = next;
    } else {
      return undefined;
    }
  }
  return table;
}

function createModule(L: LuaThread): number {
  const name = L.checkString(1);
  const { loaded, globals } = L.state;
  let table = L.index(loaded, name);
  if (!(table instanceof LuaTable)) {
    table = findTable(globals, name);
    if (table === undefined) {
      throw L.error(`name conflict for module: ${name}`);
    }
    L.setIndex(loaded, name, table);
  }
  if (L.index(table, '_NAME') === undefined) {
    L.setIndex(table, '_M', table);
    L.setIndex(table, '_NAME', name);
    L.setIndex(table, '_PACKAGE', name.slice(0, name.lastIndexOf('.') + 1));
  }
  const caller = L.callerAt(1);
  if (caller === undefined) {
    throw L.error('no calling stack.');
  }
  if (caller.proto === null) {
    throw L.error('module() can not be called from GFunctions.');
  }
  caller.env = table as LuaTable;
  const count = L.argCount;
  for (let i = 2; i <= count; i++) {
    L.push(L.arg(i));
    L.push(table);
    L.call(1, 0);
  }
  L.push(table);
  return 1;
}

/** Marks a module that is being loaded. */
const LOADING = new LuaUserData(undefined);

function requireModule(L: LuaThread): number {
  const name = L.checkString(1);
  const { loaded, loaders } = L.state;
  const known = L.index(loaded, name);
  if (isTruthy(known)) {
    if (known === LOADING) {
      throw L.error(`loop or previous error loading module: ${name}`);
    }
    L.push(known);
    return 1;
  }
  const messages: string[] = [];
  let loader: LuaFunction | undefined;
  for (let i = 1; loader === undefined; i++) {
    const searcher = loaders.getIndex(i);
    if (searcher === undefined) {
      throw L.error(`module ${name} not found:\n\t${messages.join('\n\t')}, `);
    }
    L.push(searcher);
    L.push(name);
    L.call(1, 1);
    const found = L.pop();
    if (found instanceof LuaFunction) {
      loader = found;
    } else if (typeof found === 'string') {
      messages.push(found);
      chargeString(found.length);
    }
  }
  L.setIndex(loaded, name, LOADING);
  L.push(loader);
  L.push(name);
  L.call(1, 1);
  const result = L.pop();
  let module = L.index(loaded, name);
  if (module === LOADING) {
    module = result ?? true;
    L.setIndex(loaded, name, module);
  }
  L.push(module);
  return 1;
}

const PACKAGE_PATH = './?.lua;/usr/local/share/lua/5.1/?.lua;/usr/local/share/lua/5.1/?/init.lua';

const PACKAGE_FUNCTIONS: Record<string, Builtin> = {
  loadlib(L) {
    throw L.error('loadlib is not supported');
  },
  seeall(L) {
    const module = L.checkTable(1);
    let metatable = visibleMetatable(L, module);
    if (metatable === undefined) {
      metatable = new LuaTable();
      module.metatable = metatable as LuaTable;
    }
    L.setIndex(metatable, '__index', L.state.globals);
    return 0;
  },
};

const LOADERS = [
  builtinFunction((L) => {
    const name = L.checkString(1);
    const preload = L.index(L.index(L.state.globals, 'package'), 'preload');
    if (!(preload instanceof LuaTable)) {
      throw L.error('package.preload must be a table');
    }
    L.push(L.index(preload, name) ?? `no field package.preload['${name}']`);
    return 1;
  }),
  // Looks for a file. Scripts have no access to files, so this reports every candidate as missing.
  builtinFunction((L) => {
    const name = L.checkString(1);
    const path = L.index(L.index(L.state.globals, 'package'), 'path');
    if (typeof path !== 'string') {
      throw L.error('package.path must be a string');
    }
    const file = name.replaceAll('.', '/');
    const messages: string[] = [];
    for (const pattern of path.split(';')) {
      const candidate = pattern.split('?').join(file);
      chargeString(candidate.length + 32);
      messages.push(`stat ${candidate}: no such file or directory`);
    }
    L.push(messages.join('\n\t'));
    return 1;
  }),
];

/** Names and functions of a library, prepared once and copied into every new state. */
export interface LibraryTemplate {
  names: string[];
  functions: LuaFunction[];
}

export function libraryTemplate(functions: Record<string, Builtin>): LibraryTemplate {
  return { names: Object.keys(functions), functions: Object.values(functions).map(builtinFunction) };
}

/** Creates the table of a library. */
export function libraryTable({ names, functions }: LibraryTemplate): LuaTable {
  return new LuaTable([], names.slice(), functions.slice());
}

const BASE = libraryTemplate(FUNCTIONS);
const PACKAGE = libraryTemplate(PACKAGE_FUNCTIONS);

/** Installs the basic functions and `package` into a new state. */
export function openBase(state: LuaState): void {
  const { globals, loaded, loaders } = state;
  globals.keys.push(...BASE.names, '_G', '_VERSION', '_GOPHER_LUA_VERSION', 'package');
  const library = libraryTable(PACKAGE);
  globals.values.push(...BASE.functions, globals, 'Lua 5.1', 'GopherLua 0.1', library);
  loaders.array.push(...LOADERS);
  library.setString('preload', new LuaTable());
  library.setString('loaders', loaders);
  library.setString('loaded', loaded);
  library.setString('path', PACKAGE_PATH);
  library.setString('cpath', '');
  library.setString('config', '/\n;\n?\n!\n-\n');
  loaded.setString('_G', globals);
}
