/** Runs scripts: sets up the state as Argo CD does, applies the limits and turns failures into ArgoErrors. */

import { ArgoError, errorMessage } from '../errors.ts';
import { libraryTable, openBase } from './base-library.ts';
import { compile } from './compiler.ts';
import { EncodeError, fromLua } from './convert.ts';
import { openCoroutine } from './coroutine-library.ts';
import { openDebug } from './debug-library.ts';
import { openChannel, openIo } from './io-library.ts';
import { LuaSyntaxError } from './lexer.ts';
import { BYTES_PER_CHARACTER, chargeBytes, enterMeter, LuaAbort, type LuaLimits } from './limits.ts';
import { openMath } from './math-library.ts';
import { openOs, SAFE_OS_LOADER } from './os-library.ts';
import { parse } from './parser.ts';
import { openString } from './string-library.ts';
import { TABLE_LIBRARY } from './table-library.ts';
import { LuaError, LuaState, MULTIPLE } from './thread.ts';
import {
  type FunctionProto,
  fromLuaString,
  LuaFunction,
  type LuaTable,
  type LuaValue,
  toLuaString,
  valueToString,
} from './value.ts';

/** Options of one script execution. */
export interface LuaOptions extends LuaLimits {
  /** Receives what the script prints, line feeds included. By default it is discarded. */
  print?: (text: string) => void;
}

/** Name of the script in error messages; gopher-lua uses it for code that does not come from a file. */
const CHUNK_NAME = '<string>';

const CACHE_SIZE = 1024;
/** Longer scripts are not cached. */
const MAX_CACHED_LENGTH = 64 * 1024;
/** Compiled scripts by source text, least recently used first. */
const compiled = new Map<string, FunctionProto>();

function compileScript(script: string): FunctionProto {
  let proto = compiled.get(script);
  if (proto !== undefined) {
    compiled.delete(script);
    compiled.set(script, proto);
    return proto;
  }
  chargeBytes(script.length * BYTES_PER_CHARACTER);
  proto = compile(parse(toLuaString(script), CHUNK_NAME), CHUNK_NAME);
  if (script.length <= MAX_CACHED_LENGTH) {
    if (compiled.size >= CACHE_SIZE) {
      compiled.delete(compiled.keys().next().value!);
    }
    compiled.set(script, proto);
  }
  return proto;
}

function createState(useOpenLibs: boolean, print: LuaOptions['print']): LuaState {
  const state = new LuaState(print === undefined ? undefined : (text) => print(fromLuaString(text)));
  openBase(state);
  const tableLibrary = libraryTable(TABLE_LIBRARY);
  state.globals.setString('table', tableLibrary);
  state.loaded.setString('table', tableLibrary);
  if (useOpenLibs) {
    openIo(state);
    openOs(state);
    openString(state);
    openMath(state);
    openDebug(state);
    openChannel(state);
    openCoroutine(state);
  }
  const packageLibrary = state.globals.getString('package') as LuaTable;
  (packageLibrary.getString('preload') as LuaTable).setString('os', SAFE_OS_LOADER);
  return state;
}

/** Runs a script and returns all values it returns. Throws an ArgoError with the code `LUA_FAILED`. */
export function runScript(
  script: string,
  globals: Iterable<[string, LuaValue]>,
  useOpenLibs: boolean,
  options: LuaOptions = {},
): LuaValue[] {
  const leave = enterMeter(options);
  let state: LuaState | undefined;
  try {
    state = createState(useOpenLibs, options.print);
    for (const [name, value] of globals) {
      state.globals.setString(name, value);
    }
    const { main } = state;
    main.push(new LuaFunction(compileScript(script), null, state.globals, []));
    main.call(0, MULTIPLE);
    return main.registers.slice(0, main.top);
  } catch (error) {
    throw toArgoError(error, state);
  } finally {
    leave();
  }
}

/** Converts a value that a script returned to JSON. Throws an ArgoError with the code `LUA_FAILED`. */
export function resultToJson(value: LuaValue, options: LuaOptions = {}): unknown {
  const leave = enterMeter(options);
  try {
    return fromLua(value);
  } catch (error) {
    throw toArgoError(error, undefined);
  } finally {
    leave();
  }
}

function toArgoError(error: unknown, state: LuaState | undefined): ArgoError {
  if (error instanceof LuaError) {
    const text = fromLuaString(valueToString(error.value));
    return luaFailed(error.isPanic && state !== undefined ? `${text}\n${state.current.traceback(0)}` : text);
  }
  if (error instanceof LuaSyntaxError) {
    return luaFailed(fromLuaString(error.message));
  }
  if (error instanceof EncodeError) {
    return luaFailed(error.message);
  }
  if (error instanceof LuaAbort) {
    return aborted(error.message, state);
  }
  if (error instanceof RangeError) {
    return aborted(error.message.includes('call stack') ? 'stack overflow' : 'memory limit exceeded', state);
  }
  return new ArgoError('LUA_FAILED', `Lua script failed: ${errorMessage(error)}`, { cause: error });
}

/** The error for an exceeded limit, with the position of the instruction that was running. */
function aborted(message: string, state: LuaState | undefined): ArgoError {
  const position = state?.current.where(0, true) ?? '';
  return luaFailed(position === '' ? message : `${position} ${message}`);
}

/** Creates the error that this module throws. */
export function luaFailed(message: string): ArgoError {
  return new ArgoError('LUA_FAILED', message);
}
