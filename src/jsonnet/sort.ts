/** `std.sort` */
import type { Machine, Task } from './machine.ts';
import { compareValues } from './operators.ts';
import { compareStrings } from './text.ts';
import { type Cell, JArray, type JFunction, type Value } from './values.ts';

/** An element with the value it is sorted by. */
interface Entry {
  readonly cell: Cell;
  readonly key: Value;
}

type Steps<Result> = Generator<Value | undefined, Result, Value>;

/** Sorts an array by the results of a function. Elements with equal keys keep their order. */
export function* sortArray(machine: Machine, array: JArray, keyFunction: JFunction): Task {
  const entries: Entry[] = [];
  for (const cell of array.cells) entries.push({ cell, key: yield machine.call(keyFunction, [cell]) });
  machine.charge(entries.length * 8);
  if (entries.every(({ key }) => typeof key === 'number')) {
    entries.sort((a, b) => (a.key as number) - (b.key as number));
  } else if (entries.every(({ key }) => typeof key === 'string')) {
    entries.sort((a, b) => compareStrings(a.key as string, b.key as string));
  } else {
    yield* new StableSort(machine, entries).run();
  }
  return new JArray(entries.map(({ cell }) => cell));
}

const BLOCK = 20;

/**
 * Go's `sort.Stable`. Comparing may evaluate elements of arrays and may fail, so the algorithm decides which
 * error a program gets.
 */
class StableSort {
  private readonly machine: Machine;
  private readonly entries: Entry[];

  constructor(machine: Machine, entries: Entry[]) {
    this.machine = machine;
    this.entries = entries;
  }

  *run(): Steps<void> {
    const { length } = this.entries;
    for (let start = 0; start < length; start += BLOCK) {
      yield* this.insertionSort(start, Math.min(start + BLOCK, length));
    }
    for (let size = BLOCK; size < length; size *= 2) {
      for (let start = 0; start + size < length; start += 2 * size) {
        yield* this.merge(start, start + size, Math.min(start + 2 * size, length));
      }
    }
  }

  private *less(i: number, j: number): Steps<boolean> {
    const order = yield compareValues(this.machine, this.entries[i]!.key, this.entries[j]!.key);
    return (order as number) < 0;
  }

  /** Moves the entry at one position to another one, and those in between by one. */
  private move(from: number, to: number): void {
    const [entry] = this.entries.splice(from, 1);
    this.entries.splice(to, 0, entry!);
  }

  private *insertionSort(start: number, end: number): Steps<void> {
    for (let i = start + 1; i < end; i++) {
      for (let j = i; j > start && (yield* this.less(j, j - 1)); j--) this.move(j, j - 1);
    }
  }

  /** Merges the sorted ranges [a, m) and [m, b) in place. */
  private *merge(a: number, m: number, b: number): Steps<void> {
    if (m - a === 1) {
      let low = m;
      let high = b;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (yield* this.less(middle, a)) low = middle + 1;
        else high = middle;
      }
      this.move(a, low - 1);
      return;
    }
    if (b - m === 1) {
      let low = a;
      let high = m;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (yield* this.less(m, middle)) high = middle;
        else low = middle + 1;
      }
      this.move(m, low);
      return;
    }
    const middle = (a + b) >>> 1;
    const n = middle + m;
    let start = m > middle ? n - b : a;
    let r = Math.min(m, middle);
    while (start < r) {
      const c = (start + r) >>> 1;
      if (yield* this.less(n - 1 - c, c)) r = c;
      else start = c + 1;
    }
    const end = n - start;
    if (start < m && m < end) {
      const moved = this.entries.splice(start, m - start);
      this.entries.splice(end - moved.length, 0, ...moved);
    }
    if (a < start && start < middle) yield* this.merge(a, start, middle);
    if (middle < end && end < b) yield* this.merge(middle, end, b);
  }
}
