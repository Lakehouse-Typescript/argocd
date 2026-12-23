/** The object `std`. */
import { HIDDEN, type ObjectNode, OP_OBJECT } from './ast.ts';
import { MANIFEST_BUILTINS } from './builtins-manifest.ts';
import { MATH_BUILTINS } from './builtins-math.ts';
import { TEXT_BUILTINS } from './builtins-text.ts';
import { VALUE_BUILTINS } from './builtins-values.ts';
import { parse } from './parser.ts';
import { ROOT_VARIABLES, resolve } from './resolve.ts';
import { SourceFile } from './source.ts';
import { STD_SOURCE } from './std-source.ts';
import {
  Environment,
  Extended,
  JFunction,
  JObject,
  Layer,
  makeObject,
  makeReadyField,
  ObjectShape,
  type Value,
} from './values.ts';

const BUILTINS = [VALUE_BUILTINS, TEXT_BUILTINS, MATH_BUILTINS, MANIFEST_BUILTINS];

let library: Layer | undefined;

/**
 * The library without `std.thisFile`. It is created once and shared by all evaluations: nothing in it depends on
 * the program that uses it.
 */
function loadLibrary(): Layer {
  const root = parse(new SourceFile('<std>', '', STD_SOURCE), () => {});
  const layout = resolve(root, () => {});
  if (root.op !== OP_OBJECT) throw new Error('std.jsonnet is not an object');
  const node: ObjectNode = root;
  // Functions that are implemented in TypeScript take precedence.
  const fields = new Map(node.shape!.fields);
  for (const [name, builtin] of BUILTINS.flatMap((builtins) => [...builtins])) {
    fields.set(name, makeReadyField(new JFunction(null, null, builtin), HIDDEN, 0));
  }
  const cells = new Array<Value>(layout.size);
  const layer = new Layer(new ObjectShape(fields), new Environment(null, cells, null, 0), node);
  cells[ROOT_VARIABLES.indexOf('$std')] = new JObject(layer);
  return layer;
}

/** The outermost environment of a file. */
export function fileEnvironment(name: string, size: number): Environment {
  library ??= loadLibrary();
  const specific = makeObject([['thisFile', name]], HIDDEN);
  const std = new JObject(new Extended(library, specific.tree));
  const cells = new Array<Value>(size);
  for (let slot = 0; slot < ROOT_VARIABLES.length; slot++) cells[slot] = std;
  return new Environment(null, cells, null, 0);
}
