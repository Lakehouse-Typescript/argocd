/**
 * Port of Go's `sort.Sort` (pattern-defeating quicksort). `table.sort` is not stable, so the order of equal elements
 * and the calls of the comparison function depend on the exact algorithm.
 */

/** Access to the elements that are being sorted. */
export interface Sortable {
  less(i: number, j: number): boolean;
  swap(i: number, j: number): void;
}

const MAX_INSERTION = 12;
const SHORTEST_NINTHER = 50;
const SHORTEST_SHIFTING = 50;
const MAX_SWAPS = 12;
const MAX_SHIFTS = 5;

const bitLength = (value: number): number => 32 - Math.clz32(value);

/** Sorts the elements 0 to length - 1. */
export function goSort(data: Sortable, length: number): void {
  quicksort(data, 0, length, bitLength(length));
}

function quicksort(data: Sortable, from: number, to: number, badPivots: number): void {
  let a = from;
  let b = to;
  let limit = badPivots;
  let wasBalanced = true;
  let wasPartitioned = true;
  for (;;) {
    const length = b - a;
    if (length <= MAX_INSERTION) {
      insertionSort(data, a, b);
      return;
    }
    if (limit === 0) {
      heapSort(data, a, b);
      return;
    }
    if (!wasBalanced) {
      breakPatterns(data, a, b);
      limit--;
    }
    let { pivot, swaps } = choosePivot(data, a, b);
    if (swaps === MAX_SWAPS) {
      reverse(data, a, b);
      pivot = b - 1 - (pivot - a);
      swaps = 0;
    }
    if (wasBalanced && wasPartitioned && swaps === 0 && partialInsertionSort(data, a, b)) {
      return;
    }
    if (a > 0 && !data.less(a - 1, pivot)) {
      a = partitionEqual(data, a, b, pivot);
      continue;
    }
    const { middle, alreadyPartitioned } = partition(data, a, b, pivot);
    wasPartitioned = alreadyPartitioned;
    const left = middle - a;
    const right = b - middle;
    const threshold = Math.trunc(length / 8);
    if (left < right) {
      wasBalanced = left >= threshold;
      quicksort(data, a, middle, limit);
      a = middle + 1;
    } else {
      wasBalanced = right >= threshold;
      quicksort(data, middle + 1, b, limit);
      b = middle;
    }
  }
}

function insertionSort(data: Sortable, a: number, b: number): void {
  for (let i = a + 1; i < b; i++) {
    for (let j = i; j > a && data.less(j, j - 1); j--) {
      data.swap(j, j - 1);
    }
  }
}

function siftDown(data: Sortable, low: number, high: number, first: number): void {
  let root = low;
  for (;;) {
    let child = 2 * root + 1;
    if (child >= high) {
      return;
    }
    if (child + 1 < high && data.less(first + child, first + child + 1)) {
      child++;
    }
    if (!data.less(first + root, first + child)) {
      return;
    }
    data.swap(first + root, first + child);
    root = child;
  }
}

function heapSort(data: Sortable, a: number, b: number): void {
  const high = b - a;
  for (let i = Math.trunc((high - 1) / 2); i >= 0; i--) {
    siftDown(data, i, high, a);
  }
  for (let i = high - 1; i >= 0; i--) {
    data.swap(a, a + i);
    siftDown(data, 0, i, a);
  }
}

function partition(
  data: Sortable,
  a: number,
  b: number,
  pivot: number,
): { middle: number; alreadyPartitioned: boolean } {
  data.swap(a, pivot);
  let i = a + 1;
  let j = b - 1;
  let alreadyPartitioned = true;
  for (;;) {
    while (i <= j && data.less(i, a)) {
      i++;
    }
    while (i <= j && !data.less(j, a)) {
      j--;
    }
    if (i > j) {
      break;
    }
    alreadyPartitioned = false;
    data.swap(i, j);
    i++;
    j--;
  }
  data.swap(j, a);
  return { middle: j, alreadyPartitioned };
}

function partitionEqual(data: Sortable, a: number, b: number, pivot: number): number {
  data.swap(a, pivot);
  let i = a + 1;
  let j = b - 1;
  for (;;) {
    while (i <= j && !data.less(a, i)) {
      i++;
    }
    while (i <= j && data.less(a, j)) {
      j--;
    }
    if (i > j) {
      return i;
    }
    data.swap(i, j);
    i++;
    j--;
  }
}

function partialInsertionSort(data: Sortable, a: number, b: number): boolean {
  let i = a + 1;
  for (let step = 0; step < MAX_SHIFTS; step++) {
    while (i < b && !data.less(i, i - 1)) {
      i++;
    }
    if (i === b) {
      return true;
    }
    if (b - a < SHORTEST_SHIFTING) {
      return false;
    }
    data.swap(i, i - 1);
    if (i - a >= 2) {
      for (let j = i - 1; j >= 1 && data.less(j, j - 1); j--) {
        data.swap(j, j - 1);
      }
    }
    if (b - i >= 2) {
      for (let j = i + 1; j < b && data.less(j, j - 1); j++) {
        data.swap(j, j - 1);
      }
    }
  }
  return false;
}

function breakPatterns(data: Sortable, a: number, b: number): void {
  const length = b - a;
  if (length < 8) {
    return;
  }
  let random = BigInt(length);
  const mask = (1n << BigInt(bitLength(length))) - 1n;
  const middle = a + Math.trunc(length / 4) * 2;
  for (let i = middle - 1; i <= middle + 1; i++) {
    random ^= BigInt.asUintN(64, random << 13n);
    random ^= random >> 7n;
    random ^= BigInt.asUintN(64, random << 17n);
    let other = Number(random & mask);
    if (other >= length) {
      other -= length;
    }
    data.swap(i, a + other);
  }
}

/** Chooses a pivot. No swaps mean that the range looks sorted, the maximum that it looks reversed. */
function choosePivot(data: Sortable, a: number, b: number): { pivot: number; swaps: number } {
  const length = b - a;
  const quarter = Math.trunc(length / 4);
  let swaps = 0;
  const median = (x: number, y: number, z: number): number => {
    let low = x;
    let middle = y;
    let high = z;
    if (data.less(middle, low)) {
      swaps++;
      [low, middle] = [middle, low];
    }
    if (data.less(high, middle)) {
      swaps++;
      [middle, high] = [high, middle];
    }
    if (data.less(middle, low)) {
      swaps++;
      middle = low;
    }
    return middle;
  };
  let i = a + quarter;
  let j = a + quarter * 2;
  let k = a + quarter * 3;
  if (length >= SHORTEST_NINTHER) {
    i = median(i - 1, i, i + 1);
    j = median(j - 1, j, j + 1);
    k = median(k - 1, k, k + 1);
  }
  return { pivot: median(i, j, k), swaps };
}

function reverse(data: Sortable, a: number, b: number): void {
  for (let i = a, j = b - 1; i < j; i++, j--) {
    data.swap(i, j);
  }
}
