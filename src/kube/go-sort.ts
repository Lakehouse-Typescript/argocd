/**
 * Go's `sort.Sort`, step for step.
 *
 * The strategic merge patch library sorts lists with a comparison that calls equal elements "less" in both
 * directions. Where they end up then depends on the algorithm, and services do have equal elements: port 53 for both
 * TCP and UDP. This port makes them end up in the same place.
 *
 * Ported from the Go standard library, copyright The Go Authors, BSD-style license (see NOTICE).
 */
type Less = (i: number, j: number) => boolean;
type Pivot = { pivot: number; hint: 'increasing' | 'decreasing' | 'unknown' };

const MAX_INSERTION = 12;
const SHORTEST_NINTHER = 50;
const SHORTEST_SHIFTING = 50;
const MAX_STEPS = 5;
const MAX_SWAPS = 12;
const MASK = 0xffff_ffff_ffff_ffffn;

/** Sorts in place; `less(a, b)` may be any function, also one that is not a proper order. */
export function goSort<T>(list: T[], isLess: (a: T, b: T) => boolean): T[] {
  new Sorter(list, isLess).sort();
  return list;
}

const bitLength = (n: number): number => 32 - Math.clz32(n);

class Sorter<T> {
  readonly #data: T[];
  readonly #less: Less;

  constructor(data: T[], isLess: (a: T, b: T) => boolean) {
    this.#data = data;
    this.#less = (i, j) => isLess(data[i]!, data[j]!);
  }

  sort(): void {
    if (this.#data.length > 1) this.#pdqsort(0, this.#data.length, bitLength(this.#data.length));
  }

  #swap(i: number, j: number): void {
    const item = this.#data[i]!;
    this.#data[i] = this.#data[j]!;
    this.#data[j] = item;
  }

  #insertionSort(a: number, b: number): void {
    for (let i = a + 1; i < b; i++) {
      for (let j = i; j > a && this.#less(j, j - 1); j--) this.#swap(j, j - 1);
    }
  }

  #siftDown(low: number, high: number, first: number): void {
    let root = low;
    for (;;) {
      let child = 2 * root + 1;
      if (child >= high) return;
      if (child + 1 < high && this.#less(first + child, first + child + 1)) child++;
      if (!this.#less(first + root, first + child)) return;
      this.#swap(first + root, first + child);
      root = child;
    }
  }

  #heapSort(a: number, b: number): void {
    const high = b - a;
    for (let i = Math.trunc((high - 1) / 2); i >= 0; i--) this.#siftDown(i, high, a);
    for (let i = high - 1; i >= 0; i--) {
      this.#swap(a, a + i);
      this.#siftDown(0, i, a);
    }
  }

  #pdqsort(from: number, to: number, badPivots: number): void {
    let a = from;
    let b = to;
    let limit = badPivots;
    let wasBalanced = true;
    let wasPartitioned = true;
    for (;;) {
      const length = b - a;
      if (length <= MAX_INSERTION) {
        this.#insertionSort(a, b);
        return;
      }
      if (limit === 0) {
        this.#heapSort(a, b);
        return;
      }
      if (!wasBalanced) {
        this.#breakPatterns(a, b);
        limit--;
      }
      let { pivot, hint } = this.#choosePivot(a, b);
      if (hint === 'decreasing') {
        for (let i = a, j = b - 1; i < j; i++, j--) this.#swap(i, j);
        pivot = b - 1 - (pivot - a);
        hint = 'increasing';
      }
      if (wasBalanced && wasPartitioned && hint === 'increasing' && this.#partialInsertionSort(a, b)) return;
      if (a > 0 && !this.#less(a - 1, pivot)) {
        a = this.#partitionEqual(a, b, pivot);
        continue;
      }
      const { middle, alreadyPartitioned } = this.#partition(a, b, pivot);
      wasPartitioned = alreadyPartitioned;
      const left = middle - a;
      const right = b - middle;
      const threshold = Math.trunc(length / 8);
      if (left < right) {
        wasBalanced = left >= threshold;
        this.#pdqsort(a, middle, limit);
        a = middle + 1;
      } else {
        wasBalanced = right >= threshold;
        this.#pdqsort(middle + 1, b, limit);
        b = middle;
      }
    }
  }

  #partition(a: number, b: number, pivot: number): { middle: number; alreadyPartitioned: boolean } {
    this.#swap(a, pivot);
    let i = a + 1;
    let j = b - 1;
    for (let round = 0; ; round++) {
      while (i <= j && this.#less(i, a)) i++;
      while (i <= j && !this.#less(j, a)) j--;
      if (i > j) {
        this.#swap(j, a);
        return { middle: j, alreadyPartitioned: round === 0 };
      }
      this.#swap(i++, j--);
    }
  }

  #partitionEqual(a: number, b: number, pivot: number): number {
    this.#swap(a, pivot);
    let i = a + 1;
    let j = b - 1;
    for (;;) {
      while (i <= j && !this.#less(a, i)) i++;
      while (i <= j && this.#less(a, j)) j--;
      if (i > j) return i;
      this.#swap(i++, j--);
    }
  }

  #partialInsertionSort(a: number, b: number): boolean {
    let i = a + 1;
    for (let step = 0; step < MAX_STEPS; step++) {
      while (i < b && !this.#less(i, i - 1)) i++;
      if (i === b) return true;
      if (b - a < SHORTEST_SHIFTING) return false;
      this.#swap(i, i - 1);
      if (i - a >= 2) for (let j = i - 1; j >= 1 && this.#less(j, j - 1); j--) this.#swap(j, j - 1);
      if (b - i >= 2) for (let j = i + 1; j < b && this.#less(j, j - 1); j++) this.#swap(j, j - 1);
    }
    return false;
  }

  #breakPatterns(a: number, b: number): void {
    const length = b - a;
    if (length < 8) return;
    let random = BigInt(length);
    const modulus = BigInt(2 ** bitLength(length) - 1);
    const middle = a + Math.trunc(length / 4) * 2;
    for (let i = middle - 1; i <= middle + 1; i++) {
      random ^= (random << 13n) & MASK;
      random ^= random >> 7n;
      random ^= (random << 17n) & MASK;
      const other = Number(random & modulus);
      this.#swap(i, a + (other >= length ? other - length : other));
    }
  }

  #choosePivot(a: number, b: number): Pivot {
    const length = b - a;
    const quarter = Math.trunc(length / 4);
    let swaps = 0;
    const median = (x: number, y: number, z: number): number => {
      let low = x;
      let middle = y;
      let high = z;
      const order = (first: number, second: number): [number, number] => {
        if (!this.#less(second, first)) return [first, second];
        swaps++;
        return [second, first];
      };
      [low, middle] = order(low, middle);
      [middle, high] = order(middle, high);
      [low, middle] = order(low, middle);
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
    j = median(i, j, k);
    return { pivot: j, hint: swaps === 0 ? 'increasing' : swaps === MAX_SWAPS ? 'decreasing' : 'unknown' };
  }
}
