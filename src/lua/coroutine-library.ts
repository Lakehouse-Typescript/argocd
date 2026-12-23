/** The `coroutine` library: a port of gopher-lua's `coroutinelib.go`. */

import { libraryTable, libraryTemplate } from './base-library.ts';
import { LuaError, type LuaState, LuaThread, YIELD } from './thread.ts';
import { builtinFunction, type LuaValue } from './value.ts';

function checkThread(L: LuaThread, n: number): LuaThread {
  const value = L.arg(n);
  if (value instanceof LuaThread) {
    return value;
  }
  throw L.typeError(n, 'thread');
}

/** Why a coroutine cannot be resumed, or undefined if it can. */
function resumeProblem(L: LuaThread, thread: LuaThread): string | undefined {
  if (L.state.current === thread) {
    return 'can not resume a running thread';
  }
  if (thread.isDead) {
    return 'can not resume a dead thread';
  }
  return thread.resumer === null && thread !== L.state.main
    ? undefined
    : 'can not resume a non-suspended thread';
}

function argumentsFrom(L: LuaThread, first: number): LuaValue[] {
  const values: LuaValue[] = [];
  for (let i = first; i <= L.argCount; i++) {
    values.push(L.arg(i));
  }
  return values;
}

function pushAll(L: LuaThread, values: LuaValue[]): number {
  L.reserve(values.length);
  for (const value of values) {
    L.push(value);
  }
  return values.length;
}

const COROUTINE_LIBRARY = libraryTemplate({
  create(L) {
    L.push(L.newThread(L.checkFunction(1)));
    return 1;
  },
  resume(L) {
    const thread = checkThread(L, 1);
    const problem = resumeProblem(L, thread);
    if (problem !== undefined) {
      L.push(false);
      L.push(problem);
      return 2;
    }
    let values: LuaValue[];
    try {
      values = L.resume(thread, argumentsFrom(L, 2));
    } catch (error) {
      if (!(error instanceof LuaError)) {
        throw error;
      }
      L.push(false);
      L.push(error.value);
      return 2;
    }
    L.push(true);
    return 1 + pushAll(L, values);
  },
  running(L) {
    L.push(L === L.state.main ? undefined : L);
    return 1;
  },
  status(L) {
    const thread = checkThread(L, 1);
    let status = 'suspended';
    if (thread.isDead) {
      status = 'dead';
    } else if (thread === L.state.current) {
      status = 'running';
    } else if (thread === L.resumer) {
      status = 'normal';
    }
    L.push(status);
    return 1;
  },
  wrap(L) {
    const thread = L.newThread(L.checkFunction(1));
    L.push(
      builtinFunction((caller) => {
        const problem = resumeProblem(caller, thread);
        if (problem !== undefined) {
          throw caller.error(problem);
        }
        return pushAll(caller, caller.resume(thread, argumentsFrom(caller, 1)));
      }),
    );
    return 1;
  },
  yield: () => YIELD,
});

export function openCoroutine(state: LuaState): void {
  state.globals.setString('coroutine', libraryTable(COROUTINE_LIBRARY));
}
