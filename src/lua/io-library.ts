/**
 * Stand-ins for gopher-lua's `io` and `channel` libraries. Scripts cannot reach files, processes or other threads:
 * `io.write` goes where `print` goes, the other functions raise an error.
 */

import { checkTypes, libraryTable, libraryTemplate } from './base-library.ts';
import { unavailable } from './os-library.ts';
import type { LuaState } from './thread.ts';
import { type Builtin, valueToString } from './value.ts';

const blocked = (library: string, names: string[]): Record<string, Builtin> =>
  Object.fromEntries(names.map((name) => [name, unavailable(`${library}.${name}`)]));

const IO_LIBRARY = libraryTemplate({
  ...blocked('io', ['close', 'flush', 'input', 'lines', 'open', 'output', 'popen', 'read', 'tmpfile']),
  type(L) {
    L.checkAny(1);
    L.push(undefined);
    return 1;
  },
  write(L) {
    for (let i = 1; i <= L.argCount; i++) {
      checkTypes(L, i, 'number', 'string');
      L.state.print?.(valueToString(L.arg(i)));
    }
    L.push(true);
    return 1;
  },
});

const CHANNEL_LIBRARY = libraryTemplate(blocked('channel', ['make', 'select']));

export function openIo(state: LuaState): void {
  state.globals.setString('io', libraryTable(IO_LIBRARY));
}

export function openChannel(state: LuaState): void {
  state.globals.setString('channel', libraryTable(CHANNEL_LIBRARY));
}
