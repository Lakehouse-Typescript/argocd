/**
 * Turns the tree of a YAML document into a JSON value, like the decoder of go-yaml v2 (`decode.go`) and the
 * conversion to JSON in `sigs.k8s.io/yaml`.
 */
import { MAX_INT64 } from '../gotemplate/strconv.ts';
import { fromCaller } from '../gotemplate/text.ts';
import { type JsonObject, setOwn } from '../json/index.ts';
import { GoFloat, GoMap, goSyntax, toJsonValue } from './go-values.ts';
import { type AliasNode, type CollectionNode, MAX_DEPTH, type ScalarNode, type YamlNode } from './parser.ts';
import { yamlError } from './reader.ts';
import { formatFloatKey, type Resolved, resolvePlain, resolveTagged, YAML_TAG_PREFIX } from './scalars.ts';

// Up to 400,000 nodes, 99% of them may come from aliases; from 4,000,000 on only 10%.
const FEW_NODES = 400_000;
const MANY_NODES = 4_000_000;

function allowedAliasRatio(nodes: number): number {
  if (nodes <= FEW_NODES) return 0.99;
  if (nodes >= MANY_NODES) return 0.1;
  return 0.99 - 0.89 * ((nodes - FEW_NODES) / (MANY_NODES - FEW_NODES));
}

/** Converts a tree to a JSON value. Throws when a part of it has no form in JSON. */
export function decodeTree(root: YamlNode): unknown {
  const decoder = new Decoder(false);
  const value = decoder.decode(root);
  return decoder.needsTypes ? toJsonValue(new Decoder(true).decode(root)) : value;
}

/**
 * Nearly all documents become plain values directly. The few with keys, numbers or bytes that JSON does not know are
 * decoded once more to values with the types of Go, which decide what the result or the error message is.
 */
class Decoder {
  /** Set when the plain result may be wrong. */
  needsTypes = false;

  private readonly isTyped: boolean;
  /** How many nodes were decoded. The document counts as one. */
  private nodes = 1;
  private nodesFromAliases = 0;
  private readonly openAliases = new Set<YamlNode>();
  private depth = 0;

  constructor(isTyped: boolean) {
    this.isTyped = isTyped;
  }

  decode(node: YamlNode): unknown {
    this.count();
    switch (node.kind) {
      case 'scalar': {
        const resolved = resolveNode(node);
        return resolved === undefined ? node.value : this.valueOf(resolved);
      }
      case 'alias':
        return this.expand(node, (target) => this.decode(target));
      case 'mapping': {
        const target = this.isTyped ? new GoMap() : {};
        this.decodeMapping(node, target);
        return target;
      }
      case 'sequence': {
        this.enter();
        const items = node.children.map((child) => this.decode(child));
        this.depth--;
        return items;
      }
    }
  }

  private count(): void {
    this.nodes++;
    if (this.openAliases.size === 0) return;
    this.nodesFromAliases++;
    if (
      this.nodesFromAliases > 100 &&
      this.nodes > 1000 &&
      this.nodesFromAliases / this.nodes > allowedAliasRatio(this.nodes)
    ) {
      throw yamlError('document contains excessive aliasing');
    }
  }

  private enter(): void {
    if (++this.depth > MAX_DEPTH) throw yamlError(`exceeded max depth of ${MAX_DEPTH}`);
  }

  /** Decodes the target of an alias. */
  private expand<T>(alias: AliasNode, decode: (target: AliasNode['target']) => T): T {
    if (this.openAliases.has(alias)) throw yamlError(`anchor '${alias.name}' value contains itself`);
    this.enter();
    this.openAliases.add(alias);
    const result = decode(alias.target);
    this.openAliases.delete(alias);
    this.depth--;
    return result;
  }

  private decodeMapping({ children }: CollectionNode, target: JsonObject | GoMap): void {
    this.enter();
    for (let i = 0; i < children.length; i += 2) {
      const key = children[i];
      const value = children[i + 1];
      if (key === undefined || value === undefined) break;
      if (isMergeKey(key)) {
        // The first mapping of a list takes precedence, so it comes last.
        const sources = value.kind === 'sequence' ? value.children.toReversed() : [value];
        for (const source of sources) this.merge(source, target);
      } else if (target instanceof GoMap) {
        target.set(this.decodeKey(key), this.decode(value));
      } else {
        setOwn(target, this.decodeKey(key) as string, this.decode(value));
      }
    }
    this.depth--;
  }

  /** Decodes a mapping, or an alias of one, into another mapping. Keys that come later overwrite these. */
  private merge(source: YamlNode, target: JsonObject | GoMap): void {
    const mapping = source.kind === 'alias' ? source.target : source;
    if (mapping.kind !== 'mapping') {
      throw yamlError('map merge requires map or sequence of maps as the value');
    }
    this.count();
    if (source.kind === 'alias') this.expand(source, () => this.merge(mapping, target));
    else this.decodeMapping(mapping, target);
  }

  /** Decodes a key: to its text in JSON, or to its value in Go. */
  private decodeKey(node: YamlNode): unknown {
    if (node.kind === 'alias') {
      this.count();
      return this.expand(node, (target) => this.decodeKey(target));
    }
    if (node.kind !== 'scalar') {
      this.decode(node);
      throw yamlError(`invalid map key: ${goSyntax(new Decoder(true).decode(node))}`);
    }
    this.count();
    const resolved = resolveNode(node);
    if (resolved === undefined) return node.value;
    if (this.isTyped) return this.valueOf(resolved);
    const { type, value } = resolved;
    if (!isPlainValue(value) || !isPlainKey(value)) this.needsTypes = true;
    return type === 'float' ? formatFloatKey(value as number) : String(value);
  }

  private valueOf({ type, value }: Resolved): unknown {
    if (this.isTyped) return type === 'float' ? new GoFloat(value as number) : value;
    if (!isPlainValue(value)) this.needsTypes = true;
    return value;
  }
}

/** False for infinity, NaN and strings that are not valid UTF-8. */
const isPlainValue = (value: unknown): boolean =>
  typeof value === 'string'
    ? fromCaller(value) === value
    : typeof value !== 'number' || Number.isFinite(value);

/** False for keys that are not allowed, and for -0, which is the same key as 0 in Go although their texts differ. */
const isPlainKey = (value: unknown): boolean =>
  value !== null && !Object.is(value, -0) && !(typeof value === 'bigint' && value > MAX_INT64);

/** What a scalar means; `undefined` means just its text. */
function resolveNode({ value, tag, isImplicit }: ScalarNode): Resolved | undefined {
  if (tag === '') return isImplicit ? resolvePlain(value) : undefined;
  const resolved = resolveTagged(tag, value);
  if (typeof resolved === 'string') throw yamlError(resolved);
  return resolved;
}

const isMergeKey = (node: YamlNode): boolean =>
  node.kind === 'scalar' &&
  node.value === '<<' &&
  (node.isImplicit || node.tag === `${YAML_TAG_PREFIX}merge`);
