/** Builds a tree of nodes from the tokens of a YAML document, like the parser of go-yaml v2 (`parserc.go`). */
import type { ArgoError } from '../errors.ts';
import { yamlError } from './reader.ts';
import { YAML_TAG_PREFIX } from './scalars.ts';
import { Scanner, type Token, type TokenType } from './scanner.ts';

/** How deeply a document may nest. The original allows 10,000 levels, but the stack of JavaScript is smaller. */
export const MAX_DEPTH = 1000;

/** A text, or a missing value. */
export interface ScalarNode {
  readonly kind: 'scalar';
  readonly value: string;
  /** The full tag. */
  readonly tag: string;
  /** Whether the text decides about the type. */
  readonly isImplicit: boolean;
}

/** A mapping or a sequence. go-yaml ignores the tags of both. */
export interface CollectionNode {
  readonly kind: 'mapping' | 'sequence';
  /** The items of a sequence, or the keys of a mapping, each followed by its value. */
  readonly children: YamlNode[];
}

/** A place where a node that is somewhere else stands too. */
export interface AliasNode {
  readonly kind: 'alias';
  readonly name: string;
  readonly target: ScalarNode | CollectionNode;
}

/** A part of a document. */
export type YamlNode = ScalarNode | CollectionNode | AliasNode;

const scalarNode = (value: string, isPlain: boolean, tag: string): ScalarNode => ({
  kind: 'scalar',
  value,
  tag,
  isImplicit: tag === '' ? isPlain : tag === '!',
});

const EMPTY = scalarNode('', true, '');

/** Parses the first document of a text. `undefined` means that there is none, or that it is empty. */
export function parseTree(text: string): YamlNode | undefined {
  return new Parser(text).parseDocument();
}

class Parser {
  private readonly scanner: Scanner;
  private readonly tagPrefixes = new Map<string, string>();
  private readonly anchors = new Map<string, ScalarNode | CollectionNode>();
  private depth = 0;

  constructor(text: string) {
    this.scanner = new Scanner(text);
  }

  parseDocument(): YamlNode | undefined {
    const first = this.nextType();
    if (first === 'stream-end') return undefined;
    const hasStart = first === 'document-start' || isDirective(first);
    this.parseDirectives();
    if (hasStart) this.expect('document-start', 'did not find expected <document start>');
    const root = hasStart && this.isAtDocumentEnd() ? undefined : this.parseNode(true, false);
    // What follows the document does not matter, except that its first token must be a valid one.
    this.scanner.peek();
    return root;
  }

  private isAtDocumentEnd(): boolean {
    const type = this.nextType();
    return type === 'document-start' || type === 'document-end' || type === 'stream-end' || isDirective(type);
  }

  private parseDirectives(): void {
    let hasVersion = false;
    for (;;) {
      const { type, value, suffix } = this.scanner.peek();
      if (type === 'version-directive') {
        if (hasVersion) throw this.error('found duplicate %YAML directive');
        if (value !== '1.1') throw this.error('found incompatible YAML document');
        hasVersion = true;
      } else if (type === 'tag-directive') {
        if (this.tagPrefixes.has(value)) throw this.error('found duplicate %TAG directive');
        this.tagPrefixes.set(value, suffix);
      } else break;
      this.scanner.skip();
    }
    if (!this.tagPrefixes.has('!')) this.tagPrefixes.set('!', '!');
    if (!this.tagPrefixes.has('!!')) this.tagPrefixes.set('!!', YAML_TAG_PREFIX);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Tokens

  private error(problem: string): ArgoError {
    // go-yaml counts the lines of these errors from 0.
    return yamlError(problem, this.scanner.peek().line);
  }

  private nextType(): TokenType {
    return this.scanner.peek().type;
  }

  /** Takes the next token if it is of this type. */
  private accept(type: TokenType): boolean {
    if (this.scanner.peek().type !== type) return false;
    this.scanner.skip();
    return true;
  }

  private expect(type: TokenType, problem: string): void {
    if (!this.accept(type)) throw this.error(problem);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Nodes

  /**
   * Parses a node. In a mapping, the `-` of a sequence need not be further to the right than the keys; such a
   * sequence is called indentless here.
   */
  private parseNode(isBlock: boolean, mayBeIndentless: boolean): YamlNode {
    let token = this.scanner.peek();
    if (token.type === 'scalar') {
      this.scanner.skip();
      return scalarNode(token.value, token.plain, '');
    }
    if (token.type === 'alias') return this.parseAlias(token.value);
    let anchor = '';
    let tagToken: Token | undefined;
    for (; ; token = this.scanner.peek()) {
      if (token.type === 'anchor' && anchor === '') anchor = token.value;
      else if (token.type === 'tag' && tagToken === undefined) tagToken = { ...token };
      else break;
      this.scanner.skip();
    }
    const tag = tagToken === undefined ? '' : this.resolveTag(tagToken);
    if (token.type === 'scalar') {
      this.scanner.skip();
      return this.register(anchor, scalarNode(token.value, token.plain, tag));
    }
    const isIndentless = mayBeIndentless && token.type === 'block-entry';
    if (isIndentless || startsCollection(token.type, isBlock))
      return this.parseCollection(token.type, anchor);
    if (anchor === '' && tag === '') throw this.error('did not find expected node content');
    return this.register(anchor, scalarNode('', true, tag));
  }

  private parseAlias(name: string): AliasNode {
    this.scanner.skip();
    const target = this.anchors.get(name);
    if (target === undefined) throw yamlError(`unknown anchor '${name}' referenced`);
    return { kind: 'alias', name, target };
  }

  private resolveTag({ value: handle, suffix, line }: Token): string {
    if (handle === '') return suffix;
    const prefix = this.tagPrefixes.get(handle);
    if (prefix === undefined) throw yamlError('found undefined tag handle', line);
    return prefix + suffix;
  }

  private register<T extends ScalarNode | CollectionNode>(anchor: string, node: T): T {
    if (anchor !== '') this.anchors.set(anchor, node);
    return node;
  }

  private parseCollection(type: TokenType, anchor: string): CollectionNode {
    if (++this.depth > MAX_DEPTH) throw yamlError(`exceeded max depth of ${MAX_DEPTH}`);
    const isMapping = type === 'block-mapping-start' || type === 'flow-mapping-start';
    const node: CollectionNode = { kind: isMapping ? 'mapping' : 'sequence', children: [] };
    this.register(anchor, node);
    if (type !== 'block-entry') this.scanner.skip();
    if (type === 'block-mapping-start') this.parseBlockMapping(node.children);
    else if (type === 'block-sequence-start') this.parseBlockSequence(node.children);
    else if (type === 'flow-mapping-start') this.parseFlowMapping(node.children);
    else if (type === 'flow-sequence-start') this.parseFlowSequence(node.children);
    else this.parseIndentlessSequence(node.children);
    this.depth--;
    return node;
  }

  private parseBlockSequence(items: YamlNode[]): void {
    while (this.accept('block-entry')) {
      const type = this.nextType();
      const isEmpty = type === 'block-entry' || type === 'block-end';
      items.push(isEmpty ? EMPTY : this.parseNode(true, false));
    }
    this.expect('block-end', "did not find expected '-' indicator");
  }

  private parseIndentlessSequence(items: YamlNode[]): void {
    while (this.accept('block-entry')) {
      const type = this.nextType();
      const isEmpty = type === 'block-entry' || type === 'key' || type === 'value' || type === 'block-end';
      items.push(isEmpty ? EMPTY : this.parseNode(true, false));
    }
  }

  private parseBlockMapping(entries: YamlNode[]): void {
    while (this.accept('key')) {
      entries.push(this.parseInBlockMapping());
      entries.push(this.accept('value') ? this.parseInBlockMapping() : EMPTY);
    }
    this.expect('block-end', 'did not find expected key');
  }

  private parseInBlockMapping(): YamlNode {
    const type = this.nextType();
    const isEmpty = type === 'key' || type === 'value' || type === 'block-end';
    return isEmpty ? EMPTY : this.parseNode(true, true);
  }

  private parseFlowSequence(items: YamlNode[]): void {
    while (this.hasFlowEntry('flow-sequence-end', items, "did not find expected ',' or ']'")) {
      items.push(this.accept('key') ? this.parseFlowPair() : this.parseNode(false, false));
    }
  }

  /** Parses a mapping with a single key in a sequence, as in `[a: b]`. */
  private parseFlowPair(): CollectionNode {
    const type = this.nextType();
    let key: YamlNode = EMPTY;
    if (type === 'value' || type === 'flow-entry' || type === 'flow-sequence-end') {
      // go-yaml skips the token, whatever it is, so that `[? : a]` is an error.
      this.scanner.skip();
    } else {
      key = this.parseNode(false, false);
    }
    return { kind: 'mapping', children: [key, this.parseFlowValue('flow-sequence-end')] };
  }

  private parseFlowMapping(entries: YamlNode[]): void {
    while (this.hasFlowEntry('flow-mapping-end', entries, "did not find expected ',' or '}'")) {
      if (!this.accept('key')) {
        // A key without a `:`, as in `{a, b}`.
        entries.push(this.parseNode(false, false), EMPTY);
        continue;
      }
      const type = this.nextType();
      const isEmpty = type === 'value' || type === 'flow-entry' || type === 'flow-mapping-end';
      entries.push(isEmpty ? EMPTY : this.parseNode(false, false));
      entries.push(this.parseFlowValue('flow-mapping-end'));
    }
  }

  /** Takes the comma in front of an entry, or the end of the collection. */
  private hasFlowEntry(end: TokenType, previous: readonly YamlNode[], problem: string): boolean {
    if (this.accept(end)) return false;
    if (previous.length === 0) return true;
    this.expect('flow-entry', problem);
    return !this.accept(end);
  }

  private parseFlowValue(end: TokenType): YamlNode {
    if (!this.accept('value')) return EMPTY;
    const type = this.nextType();
    return type === 'flow-entry' || type === end ? EMPTY : this.parseNode(false, false);
  }
}

const isDirective = (type: TokenType): boolean => type === 'version-directive' || type === 'tag-directive';

function startsCollection(type: TokenType, isBlock: boolean): boolean {
  return (
    type === 'flow-mapping-start' ||
    type === 'flow-sequence-start' ||
    (isBlock && (type === 'block-mapping-start' || type === 'block-sequence-start'))
  );
}
