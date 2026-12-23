/**
 * Random Jsonnet programs, most of which succeed. They combine objects, inheritance, `self`, `super`, `$`, locals,
 * functions, comprehensions, operators and the standard library.
 */

/** Reproducible random integers from 0 up to a limit (mulberry32). */
export function createRandom(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % limit;
  };
}

/** Type of an expression. All objects have the same fields, see {@link FIELDS}. */
type Type = 'number' | 'string' | 'boolean' | 'numbers' | 'strings' | 'object';

const TYPES: readonly Type[] = ['number', 'string', 'boolean', 'numbers', 'strings', 'object'];

const FIELDS: readonly (readonly [name: string, type: Type, optional: boolean])[] = [
  ['n', 'number', false],
  ['s', 'string', false],
  ['l', 'numbers', false],
  ['o', 'object', false],
  ['h', 'number', true],
  ['_q', 'boolean', true],
];

const LITERALS: Readonly<Record<Type, readonly string[]>> = {
  number: ['0', '1', '2', '3', '7', '0.5', '-1', '100'],
  string: ['""', '"a"', '"bc"', "'x\\n'", '"é😀"', '@"\\q"'],
  boolean: ['true', 'false'],
  numbers: ['[]', '[1]', '[3, 1, 2]'],
  strings: ['["a"]', '["b", "a", "b"]', '[]'],
  object: ['{ n: 1, s: "s", l: [1, 2], o: {} }', '{ n: 2, s: "s", l: [1, 2], o: {} }'],
};

/** What an expression can refer to. */
interface Scope {
  readonly variables: ReadonlyMap<string, Type>;
  readonly inObject: boolean;
  /** Whether there is an object on the left side that `super` and `+:` can refer to. */
  readonly hasSuper: boolean;
}

class Generator {
  private readonly random: (limit: number) => number;

  constructor(seed: number) {
    this.random = createRandom(seed);
  }

  program(): string {
    const type = this.pick<Type>('object', 'object', 'numbers', 'string', 'number', 'strings');
    const scope = { variables: new Map(), inObject: false, hasSuper: false };
    return this.expression(type, 2 + this.random(4), scope);
  }

  private pick<T>(...choices: readonly T[]): T {
    return choices[this.random(choices.length)]!;
  }

  private bind(scope: Scope, type: Type, name = this.pick('x', 'y', 'z')): [name: string, inner: Scope] {
    return [name, { ...scope, variables: new Map([...scope.variables, [name, type]]) }];
  }

  private list(type: Type, depth: number, scope: Scope): string {
    return Array.from({ length: this.random(4) }, () => this.expression(type, depth, scope)).join(', ');
  }

  private expression(type: Type, depth: number, scope: Scope): string {
    const field = FIELDS.find(([, fieldType, optional]) => fieldType === type && !optional)?.[0];
    if (field !== undefined && scope.inObject && depth < 3 && this.random(3) === 0) {
      return `${this.pick('self', 'self', scope.hasSuper ? 'super' : 'self', '$')}.${field}`;
    }
    if (depth <= 0 || this.random(9) === 0) return this.leaf(type, scope);
    const inner = depth - 1;
    const other = this.pick(...TYPES);
    switch (this.random(16)) {
      case 0: {
        const [name, body] = this.bind(scope, other);
        return `(local ${name} = ${this.expression(other, inner, scope)}; ${this.expression(type, inner, body)})`;
      }
      case 1:
        return this.call(type, inner, scope);
      case 2: {
        const [whenTrue, whenFalse] = [0, 1].map(() => this.expression(type, inner, scope));
        return `(if ${this.expression('boolean', inner, scope)} then ${whenTrue} else ${whenFalse})`;
      }
      case 3:
        if (field === undefined) return this.leaf(type, scope);
        return `(${this.expression('object', inner, scope)}).${field}`;
      case 4:
        return `[${this.expression(type, inner, scope)}, ${this.expression(other, inner, scope)}][0]`;
      default:
        return this.pick(...this.forms(type, inner, scope))();
    }
  }

  private leaf(type: Type, scope: Scope): string {
    const names = [...scope.variables].filter(([, of]) => of === type).map(([name]) => name);
    return names.length > 0 && this.random(4) > 0 ? this.pick(...names) : this.pick(...LITERALS[type]);
  }

  /** Defines a function with a default argument and calls it. */
  private call(type: Type, depth: number, scope: Scope): string {
    const types = [this.pick(...TYPES), this.pick(...TYPES)] as const;
    const [first, afterFirst] = this.bind(scope, types[0]);
    const [second, body] = this.bind(afterFirst, types[1], 'w');
    const preset = this.leaf(types[1], afterFirst);
    const definition = `local f(${first}, ${second}=${preset}) = ${this.expression(type, depth, body)}`;
    const named = this.pick('', `${first}=`);
    const optional = this.pick('', `, ${second}=${this.expression(types[1], depth, scope)}`);
    const strict = this.pick('', '', ' tailstrict');
    return `(${definition}; f(${named}${this.expression(types[0], depth, scope)}${optional})${strict})`;
  }

  /** Ways to compute a value of a type. */
  private forms(type: Type, depth: number, scope: Scope): readonly (() => string)[] {
    const of = (wanted: Type, levels = depth): string => this.expression(wanted, levels, scope);
    const lambda = (parameter: Type, result: Type): string => {
      const [name, body] = this.bind(scope, parameter);
      return `function(${name}) ${this.expression(result, depth, body)}`;
    };
    const comprehension = (item: Type, list: Type): string => {
      const [name, body] = this.bind(scope, item);
      const condition = this.pick('', ` if ${this.expression('boolean', depth, body)}`);
      return `[${this.expression(item, depth, body)} for ${name} in ${of(list)}${condition}]`;
    };
    const any = (): string => of(this.pick(...TYPES));
    switch (type) {
      case 'number':
        return [
          () =>
            `(${of(type)} ${this.pick('+', '-', '*', '%', '&', '|', '^')} ${this.pick('3', '5', of(type, 0))})`,
          () => `(${of(type)} + ${of(type)})`,
          () => `std.length(${any()})`,
          () => `std.fold${this.pick('l', 'r')}(function(a, b) a + b, ${of('numbers')}, ${of(type, 0)})`,
          () => `std.${this.pick('floor', 'abs', 'ceil', 'round', 'sign')}(${of(type)})`,
          () => `std.${this.pick('max', 'min')}(${of(type)}, ${of(type)})`,
          () => `std.sum(${of('numbers')})`,
          () => `-(${of(type)})`,
          () => `std.count(${of('strings')}, ${of('string', 0)})`,
          () => `std.get(${of('object')}, ${this.pick('"n"', '"nope"')}, ${of(type, 0)})`,
        ];
      case 'string':
        return [
          () => `(${of(type)} + ${any()})`,
          () => `std.toString(${any()})`,
          () => `("%s|%5s" % [${any()}, ${of(type)}])`,
          () => `("%05.1f%x" % [${of('number')}, std.floor(${of('number', 0)})])`,
          () => `std.join(${of(type, 0)}, ${of('strings')})`,
          () => `std.${this.pick('asciiUpper', 'escapeStringJson', 'trim', 'md5', 'base64')}(${of(type)})`,
          () => {
            const name = this.pick(
              'manifestYamlDoc',
              'manifestJson',
              'manifestJsonMinified',
              'manifestPython',
            );
            return `std.${name}(${of(this.pick('object', 'numbers', 'strings'))})`;
          },
          () => `std.strReplace(${of(type)}, "a", ${of(type)})`,
          () => `(${of(type)})[${this.pick('0', '1', '')}:${this.pick('2', '', '5')}]`,
          () => `std.substr(${of(type)}, 1, 2)`,
          () => `std.type(${any()})`,
          () => `std.manifestTomlEx(${of('object')}, "")`,
        ];
      case 'boolean':
        return [
          () => {
            const compared = this.pick(...TYPES);
            return `(${of(compared)} ${this.pick('==', '!=')} ${of(compared)})`;
          },
          () => `(${of('number')} ${this.pick('<', '<=', '>', '>=')} ${of('number')})`,
          () => `(${of('numbers')} ${this.pick('<', '>=')} ${of('numbers')})`,
          () => `(${of(type)} ${this.pick('&&', '||')} ${of(type)})`,
          () => `!(${of(type)})`,
          () => `(${this.pick('"n"', '"zz"', '"l"')} in ${of('object')})`,
          () => `std.objectHas(${of('object')}, ${this.pick('"h"', '"n"')})`,
          () => `std.member(${of('strings')}, ${of('string', 0)})`,
        ];
      case 'numbers':
        return [
          () => `[${this.list('number', depth, scope)}]`,
          () => comprehension('number', type),
          () => `std.map(${lambda('number', 'number')}, ${of(type)})`,
          () => `std.filter(${lambda('number', 'boolean')}, ${of(type)})`,
          () => `(${of(type)} + ${of(type)})`,
          () => `std.${this.pick('sort', 'reverse', 'set', 'uniq')}(${of(type)})`,
          () => `(${of(type)})[${this.pick('', '1')}:${this.pick('', '2')}:${this.pick('', '2')}]`,
          () => `std.set${this.pick('Union', 'Inter')}(std.set(${of(type)}), std.set(${of(type)}))`,
          () => `std.sort(${of(type)}, ${lambda('number', 'number')})`,
          () => `std.remove(${of(type)}, 1)`,
        ];
      case 'strings':
        return [
          () => `[${this.list('string', depth, scope)}]`,
          () => comprehension('string', type),
          () => `std.objectFields${this.pick('', 'All')}(${of('object')})`,
          () => `std.split(${of('string')}, "a")`,
          () => `std.stringChars(${of('string')})`,
          () => `std.${this.pick('sort', 'set')}(${of(type)})`,
          () => `(${of(type)} + ${of(type)})`,
        ];
      default:
        return this.objectForms(depth, scope);
    }
  }

  private objectForms(depth: number, scope: Scope): readonly (() => string)[] {
    const base = (levels = depth): string => this.object(levels, scope, false);
    const change = (): string => this.object(depth, { ...scope, hasSuper: true }, true);
    const any = (): string => this.expression('object', depth, scope);
    return [
      base,
      base,
      () => `(${base()} + ${change()})`,
      () => `${base()}${change()}`,
      () => `(${any()} + ${change()})`,
      () => `(${any()} + ${change()} + ${change()})`,
      () => `std.mergePatch(${any()}, ${this.object(depth, scope, true)})`,
      () => {
        const [name, inner] = this.bind({ ...scope, inObject: false }, 'string');
        const value = this.expression(this.pick(...TYPES), depth, inner);
        const names = this.expression('strings', depth, scope);
        return `(${base(0)} + { [${name}]: ${value} for ${name} in std.set(${names}) })`;
      },
      () => `(std.prune(${base()}) + ${base(0)})`,
      () => `(std.objectRemoveKey(${any()}, "q") + ${base(0)})`,
    ];
  }

  /** An object with all fields, or with some of them to be added to another object. */
  private object(depth: number, outer: Scope, isPartial: boolean): string {
    let scope: Scope = { ...outer, inObject: true };
    const members: string[] = [];
    if (this.random(3) === 0) {
      const type = this.pick<Type>('number', 'string', 'numbers');
      members.push(`local v = ${this.expression(type, depth - 1, scope)}`);
      scope = this.bind(scope, type, 'v')[1];
    }
    for (const [field, type, optional] of FIELDS) {
      if ((isPartial || optional) && this.random(2) === 0) continue;
      const name = this.pick(field, field, `"${field}"`, `["${field}"]`);
      const plus = isPartial && outer.hasSuper && !optional && this.random(3) === 0 ? '+' : '';
      const colon = field === 'h' ? '::' : this.pick(':', ':', ':', '::', ':::');
      const levels = !isPartial && this.random(3) > 0 ? 0 : depth - 1;
      const value = type === 'object' && levels <= 0 ? '{}' : this.expression(type, levels, scope);
      members.push(`${name}${plus}${colon} ${value}`);
    }
    if (this.random(6) === 0) members.push('assert std.length(self.s) < 500 : "long"');
    for (let i = members.length - 1; i > 0; i--) {
      const j = this.random(i + 1);
      [members[i], members[j]] = [members[j]!, members[i]!];
    }
    return `{ ${members.join(', ')} }`;
  }
}

/** Returns different programs of up to `maxLength` characters. The same seed always gives the same programs. */
export function randomPrograms(seed: number, count: number, maxLength: number): string[] {
  const generator = new Generator(seed);
  const programs = new Set<string>();
  while (programs.size < count) {
    const program = generator.program();
    if (program.length > 20 && program.length <= maxLength) programs.add(program);
  }
  return [...programs];
}
