/** The `debug` library: a port of gopher-lua's `debuglib.go`. */

import { checkTypes, libraryTable, libraryTemplate, setMetatable } from './base-library.ts';
import { toInt } from './number.ts';
import { type LuaState, LuaThread } from './thread.ts';
import { LuaFunction, LuaTable, type LuaValue, typeName } from './value.ts';

/** Describes a function, or the function that runs at a stack level. */
function info(L: LuaThread, target: LuaFunction | number, what: string): LuaTable | undefined {
  const frame = typeof target === 'number' ? L.frameAt(target) : undefined;
  const fn = typeof target === 'number' ? frame?.fn : target;
  if (fn === undefined || /[^fSlun]/.test(what)) {
    return undefined;
  }
  const { proto } = fn;
  const table = new LuaTable();
  const describesSource = what.includes('S');
  if (frame !== undefined && what.includes('n')) {
    table.setString('name', L.nameOf(frame) || undefined);
  }
  let kind = '';
  if (describesSource) {
    kind = proto === null ? 'G' : 'Lua';
    if (frame !== undefined && L.isBottom(frame)) {
      kind = 'main';
    } else if (proto !== null && frame !== undefined && frame.tailCalls > 0) {
      kind = 'tail';
    }
  }
  let line = 0;
  if (what.includes('l')) {
    line = proto === null || frame === undefined ? -1 : (proto.lines[frame.pc - 1] ?? 0);
  }
  table.setString('what', kind);
  table.setString('source', describesSource && proto !== null ? proto.sourceName : '');
  table.setString('currentline', line);
  table.setString('nups', what.includes('u') ? fn.upvalues.length : 0);
  table.setString('linedefined', describesSource && proto !== null ? proto.lineDefined : 0);
  table.setString('lastlinedefined', describesSource && proto !== null ? proto.lastLineDefined : 0);
  table.setString('func', what.includes('f') ? fn : undefined);
  return table;
}

/** Name and register of the local variable that the first two arguments select. */
function findLocal(L: LuaThread): { name: string; register: number } | undefined {
  const level = L.checkInt(1);
  const index = L.checkInt(2);
  const frame = L.frameAt(level);
  if (frame === undefined) {
    throw L.argError(1, 'level out of range');
  }
  return L.findLocal(frame, index);
}

const DEBUG_LIBRARY = libraryTemplate({
  getfenv(L) {
    const value = L.checkAny(1);
    let env: LuaValue;
    if (value instanceof LuaFunction) {
      env = value.env ?? L.state.globals;
    } else if (value instanceof LuaThread) {
      env = value.env;
    }
    L.push(env);
    return 1;
  },
  getinfo(L) {
    checkTypes(L, 1, 'function', 'number');
    const target = L.arg(1);
    const what = L.optString(2, 'Slunf');
    L.push(info(L, typeof target === 'number' ? toInt(target) : (target as LuaFunction), what));
    return 1;
  },
  getlocal(L) {
    const local = findLocal(L);
    if (local === undefined) {
      L.push(undefined);
      return 1;
    }
    L.push(local.name);
    L.push(L.registers[local.register]);
    return 2;
  },
  getmetatable(L) {
    L.push(L.metatable(L.checkAny(1)));
    return 1;
  },
  getupvalue(L) {
    const fn = L.checkFunction(1);
    const index = L.checkInt(2) - 1;
    const upvalue = fn.upvalues[index];
    if (upvalue === undefined) {
      L.push(undefined);
      return 1;
    }
    L.push(fn.proto?.upvalueNames[index]);
    L.push(upvalue.get());
    return 2;
  },
  setfenv(L) {
    const value = L.checkAny(1);
    const env = L.checkAny(2);
    if (!(env instanceof LuaTable)) {
      throw L.error(`cannot use ${typeName(env)} as an environment`);
    }
    // The library functions are shared between scripts, so their environment cannot change.
    if (value instanceof LuaThread || (value instanceof LuaFunction && value.proto !== null)) {
      value.env = env;
    }
    return 0;
  },
  setlocal(L) {
    const local = findLocal(L);
    const value = L.checkAny(3);
    if (local !== undefined) {
      L.registers[local.register] = value;
    }
    L.push(local?.name);
    return 1;
  },
  setmetatable(L) {
    checkTypes(L, 2, 'nil', 'table');
    setMetatable(L, L.arg(1), L.arg(2) as LuaTable | undefined);
    L.push(L.arg(1));
    return 1;
  },
  setupvalue(L) {
    const fn = L.checkFunction(1);
    const index = L.checkInt(2) - 1;
    const value = L.checkAny(3);
    fn.upvalues[index]?.set(value);
    L.push(fn.proto?.upvalueNames[index]);
    return 1;
  },
  traceback(L) {
    const level = L.optInt(2, 1);
    const first = L.arg(1);
    const thread = first instanceof LuaThread ? first : L;
    const trace = thread.traceback(level).trim();
    L.push(typeof first === 'string' && first !== '' ? `${first}\n${trace}` : trace);
    return 1;
  },
});

export function openDebug(state: LuaState): void {
  state.globals.setString('debug', libraryTable(DEBUG_LIBRARY));
}
