/** The `table` library: a port of gopher-lua's `tablelib.go`. */

import { libraryTemplate } from './base-library.ts';
import { goSort } from './go-sort.ts';
import { chargeSteps, chargeString } from './limits.ts';
import { formatNumber } from './number.ts';
import { isTruthy } from './thread.ts';
import { type LuaValue, typeName } from './value.ts';

export const TABLE_LIBRARY = libraryTemplate({
  concat(L) {
    const table = L.checkTable(1);
    const separator = L.optString(2, '');
    const length = table.length();
    let from = L.optInt(3, 1);
    const to = Math.min(L.optInt(4, length), length);
    if (L.argCount === 3 && (from > length || from < 1)) {
      L.push('');
      return 1;
    }
    from = Math.max(Math.min(from, length), 1);
    let size = 0;
    const parts: string[] = [];
    for (let i = from; i <= to; i++) {
      const value = table.getIndex(i);
      if (typeof value !== 'string' && typeof value !== 'number') {
        throw L.error(`invalid value (${typeName(value)}) at index ${i} in table for concat`);
      }
      const text = typeof value === 'string' ? value : formatNumber(value);
      parts.push(text);
      size += text.length + (i < to ? separator.length : 0);
      // gopher-lua puts every element and separator on the stack, which limits the number of elements.
      L.reserve(parts.length * 2 - 1);
    }
    chargeSteps(parts.length);
    chargeString(size);
    // A single number is returned as it is.
    L.push(from === to ? table.getIndex(from) : parts.join(separator));
    return 1;
  },
  getn(L) {
    L.push(L.checkTable(1).length());
    return 1;
  },
  insert(L) {
    const table = L.checkTable(1);
    const count = L.argCount;
    if (count === 1) {
      throw L.error('wrong number of arguments');
    }
    if (count === 2) {
      table.append(L.arg(2));
    } else {
      table.insert(L.checkInt(2), L.checkAny(3));
    }
    return 0;
  },
  maxn(L) {
    L.push(L.checkTable(1).length());
    return 1;
  },
  remove(L) {
    const table = L.checkTable(1);
    L.push(table.remove(L.argCount === 1 ? -1 : L.checkInt(2)));
    return 1;
  },
  sort(L) {
    const table = L.checkTable(1);
    const compare = L.argCount === 1 ? null : L.checkFunction(2);
    table.prepare();
    const values: LuaValue[] = table.array;
    goSort(
      {
        less(i, j) {
          chargeSteps(2);
          if (compare === null) {
            return L.lessThan(values[i], values[j]);
          }
          L.push(compare);
          L.push(values[i]);
          L.push(values[j]);
          L.call(2, 1);
          return isTruthy(L.pop());
        },
        swap(i, j) {
          const value = values[i];
          values[i] = values[j];
          values[j] = value;
        },
      },
      values.length,
    );
    return 0;
  },
});
