/** Sets of fields, the data structure behind `metadata.managedFields`. */
import { wrapError } from '../errors.ts';
import { isObject } from '../json/index.ts';
import {
  compareElements,
  notAnObject,
  type Path,
  type PathElement,
  parseElement,
  pathText,
  printElement,
  printString,
} from './path.ts';

/** The position of an element in a sorted list, or `-1 - position` of the place where it belongs. */
function search(elements: readonly PathElement[], element: PathElement): number {
  let low = 0;
  let high = elements.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const order = compareElements(elements[middle]!, element);
    if (order === 0) return middle;
    if (order < 0) low = middle + 1;
    else high = middle;
  }
  return -1 - low;
}

/** Goes through two sorted lists at once. The callback gets the positions of each element, -1 where it is missing. */
function zip(
  left: readonly PathElement[],
  right: readonly PathElement[],
  visit: (i: number, j: number) => void,
): void {
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    let order = 0;
    if (i === left.length) order = 1;
    else if (j === right.length) order = -1;
    else order = compareElements(left[i]!, right[j]!);
    visit(order > 0 ? -1 : i, order < 0 ? -1 : j);
    if (order <= 0) i++;
    if (order >= 0) j++;
  }
}

/** A map with path elements as keys, in the order of the elements. */
export class ElementMap<V> {
  readonly #elements: PathElement[] = [];
  readonly #values: V[] = [];

  get elements(): readonly PathElement[] {
    return this.#elements;
  }

  get values(): readonly V[] {
    return this.#values;
  }

  has(element: PathElement): boolean {
    return search(this.#elements, element) >= 0;
  }

  get(element: PathElement): V | undefined {
    const at = search(this.#elements, element);
    return at < 0 ? undefined : this.#values[at];
  }

  set(element: PathElement, value: V): void {
    const at = search(this.#elements, element);
    if (at >= 0) {
      this.#values[at] = value;
    } else {
      this.#elements.splice(-1 - at, 0, element);
      this.#values.splice(-1 - at, 0, value);
    }
  }
}

/**
 * A set of paths. A path in the set says nothing about the paths below or above it.
 *
 * The operations that combine sets return a new set, which may share parts with its operands: add paths only to sets
 * that you built yourself.
 */
export class FieldSet {
  readonly #members: PathElement[] = [];
  readonly #children = new ElementMap<FieldSet>();

  /** Creates a set of the given paths. */
  constructor(...paths: Path[]) {
    for (const path of paths) this.insert(path);
  }

  /** Reads the `fieldsV1` value of an entry of `managedFields`. Elements of an unknown kind are left out. */
  static fromFieldsV1(fields: unknown): FieldSet {
    return parseNode(fields).set;
  }

  /** Adds a path. The empty path, which stands for the whole object, is never a member. */
  insert(path: Path): void {
    if (path.length === 0) return;
    let set: FieldSet = this;
    for (const element of path.slice(0, -1)) {
      let child = set.#children.get(element);
      if (!child) {
        child = new FieldSet();
        set.#children.set(element, child);
      }
      set = child;
    }
    set.add(path[path.length - 1]!);
  }

  /** Adds a path of one element. */
  add(element: PathElement): void {
    const at = search(this.#members, element);
    if (at < 0) this.#members.splice(-1 - at, 0, element);
  }

  /** Replaces all paths below an element by the paths of another set. */
  setChildren(element: PathElement, children: FieldSet): void {
    if (children.#members.length > 0 || children.#children.elements.length > 0) {
      this.#children.set(element, children);
    }
  }

  /** True when exactly this path is in the set. */
  has(path: Path): boolean {
    let set: FieldSet | undefined = this;
    for (const element of path.slice(0, -1)) {
      set = set.#children.get(element);
      if (!set) return false;
    }
    return path.length > 0 && search(set.#members, path[path.length - 1]!) >= 0;
  }

  /** The number of paths. */
  get size(): number {
    return this.#children.values.reduce((sum, child) => sum + child.size, this.#members.length);
  }

  /** True when there are no paths. */
  get isEmpty(): boolean {
    return this.#members.length === 0 && this.#children.values.every((child) => child.isEmpty);
  }

  /** True when both sets have the same paths. */
  equals(other: FieldSet): boolean {
    let same = true;
    zip(this.#members, other.#members, (i, j) => {
      if (i < 0 || j < 0) same = false;
    });
    zip(this.#children.elements, other.#children.elements, (i, j) => {
      const child = this.#children.values[i] ?? new FieldSet();
      same &&= child.equals(other.#children.values[j] ?? new FieldSet());
    });
    return same;
  }

  /** The paths that start with an element, without that element. */
  withPrefix(element: PathElement): FieldSet {
    return this.#children.get(element) ?? new FieldSet();
  }

  /** Calls `visit` for each path: the members of a level in order, then the paths below them. */
  forEach(visit: (path: Path) => void, prefix: Path = []): void {
    for (const element of this.#members) visit([...prefix, element]);
    this.#children.elements.forEach((element, i) => {
      this.#children.values[i]!.forEach(visit, [...prefix, element]);
    });
  }

  /** The paths that are in at least one of the sets. */
  union(other: FieldSet): FieldSet {
    const result = new FieldSet();
    zip(this.#members, other.#members, (i, j) => {
      result.#members.push((i < 0 ? other.#members[j] : this.#members[i])!);
    });
    this.#zipChildren(other, result, (mine, theirs) =>
      mine && theirs ? mine.union(theirs) : (mine ?? theirs),
    );
    return result;
  }

  /** The paths that are in both sets. */
  intersection(other: FieldSet): FieldSet {
    const result = new FieldSet();
    zip(this.#members, other.#members, (i, j) => {
      if (i >= 0 && j >= 0) result.#members.push(this.#members[i]!);
    });
    this.#zipChildren(other, result, (mine, theirs) => mine && theirs && nonEmpty(mine.intersection(theirs)));
    return result;
  }

  /** The paths that are not in the other set. A path stays when the other set has only a path above or below it. */
  difference(other: FieldSet): FieldSet {
    const result = this.#withoutMembers(other);
    this.#zipChildren(other, result, (mine, theirs) =>
      mine && theirs ? nonEmpty(mine.difference(theirs)) : mine,
    );
    return result;
  }

  /** The paths that are not in the other set and are not below one of its paths. */
  recursiveDifference(other: FieldSet): FieldSet {
    const result = this.#withoutMembers(other);
    this.#zipChildren(other, result, (mine, theirs, element) => {
      if (!mine || search(other.#members, element) >= 0) return undefined;
      return theirs ? nonEmpty(mine.recursiveDifference(theirs)) : mine;
    });
    return result;
  }

  #withoutMembers(other: FieldSet): FieldSet {
    const result = new FieldSet();
    zip(this.#members, other.#members, (i, j) => {
      if (j < 0) result.#members.push(this.#members[i]!);
    });
    return result;
  }

  /** Fills the children of `result` with what `combine` makes of the children of this set and of `other`. */
  #zipChildren(
    other: FieldSet,
    result: FieldSet,
    combine: (
      mine: FieldSet | undefined,
      theirs: FieldSet | undefined,
      element: PathElement,
    ) => FieldSet | undefined,
  ): void {
    const mine = this.#children;
    const theirs = other.#children;
    zip(mine.elements, theirs.elements, (i, j) => {
      const element = (i < 0 ? theirs.elements[j] : mine.elements[i])!;
      const child = combine(mine.values[i], theirs.values[j], element);
      if (child) result.#children.set(element, child);
    });
  }

  /** The set as the text of a `fieldsV1` value, byte for byte as the API server writes it. */
  toFieldsV1(): string {
    return this.#print(false);
  }

  #print(isMember: boolean): string {
    const parts: string[] = [];
    zip(this.#members, this.#children.elements, (i, j) => {
      const element = (i < 0 ? this.#children.elements[j] : this.#members[i])!;
      const child = this.#children.values[j];
      parts.push(`${printString(printElement(element))}:${child ? child.#print(i >= 0) : '{}'}`);
    });
    if (isMember && parts.length > 0) parts.unshift('".":{}');
    return `{${parts.join(',')}}`;
  }

  /** One path per line, for messages and tests. */
  toString(): string {
    const lines: string[] = [];
    this.forEach((path) => {
      lines.push(pathText(path));
    });
    return lines.join('\n');
  }
}

const nonEmpty = (set: FieldSet): FieldSet | undefined => (set.isEmpty ? undefined : set);

/** Reads one level of `fieldsV1`. A level is itself a member when it has a `.` or no children. */
function parseNode(fields: unknown): { set: FieldSet; isMember: boolean } {
  const set = new FieldSet();
  if (fields === null) return { set, isMember: true };
  if (!isObject(fields)) throw notAnObject('ReadMapCB', fields);
  let isMember = false;
  let isLeaf = true;
  for (const key of Object.keys(fields)) {
    if (key === '.') {
      isMember = true;
      continue;
    }
    let element: PathElement | undefined;
    try {
      element = parseElement(key);
    } catch (error) {
      throw wrapError('parsing key as path element', error);
    }
    if (element === undefined) continue;
    const child = parseNode(fields[key]);
    if (child.isMember) set.add(element);
    set.setChildren(element, child.set);
    isLeaf = false;
  }
  return { set, isMember: isMember || isLeaf };
}
