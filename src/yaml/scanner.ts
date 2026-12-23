/**
 * Splits YAML text into tokens exactly like go-yaml v2 (`scannerc.go` and `readerc.go`), which accepts more than the
 * specification in some places and less in others.
 */
import {
  AMPERSAND,
  ASTERISK,
  CLOSE_BRACE,
  CLOSE_BRACKET,
  COLON,
  COMMA,
  DOT,
  DOUBLE_QUOTE,
  EXCLAMATION_MARK,
  GREATER_THAN,
  HASH,
  isBlank,
  isBlankOrEnd,
  LESS_THAN,
  MINUS,
  NUL,
  OPEN_BRACE,
  OPEN_BRACKET,
  PERCENT,
  PIPE,
  QUESTION_MARK,
  SINGLE_QUOTE,
  SPACE,
  TAB,
} from './characters.ts';
import { countCharacters } from './reader.ts';
import { ScalarReader } from './scalar-reader.ts';

/** The kinds of tokens. `block-*-start` and `block-end` come from indentation, not from characters. */
export type TokenType =
  | 'alias'
  | 'anchor'
  | 'block-end'
  | 'block-entry'
  | 'block-mapping-start'
  | 'block-sequence-start'
  | 'document-end'
  | 'document-start'
  | 'flow-entry'
  | 'flow-mapping-end'
  | 'flow-mapping-start'
  | 'flow-sequence-end'
  | 'flow-sequence-start'
  | 'key'
  | 'scalar'
  | 'stream-end'
  | 'tag'
  | 'tag-directive'
  | 'value'
  | 'version-directive';

/** A piece of YAML syntax. */
export interface Token {
  type: TokenType;
  /** Line of the first character, counted from 0. */
  line: number;
  /** Text of a scalar, name of an anchor or alias, handle of a tag, or version of a %YAML directive. */
  value: string;
  /** The rest of a tag after its handle, or the prefix that a %TAG directive defines. */
  suffix: string;
  /** True for a scalar without quotes that is not a block scalar. */
  plain: boolean;
  /** Set when the token may start a mapping key, which only a later `:` tells. */
  key: SimpleKey | undefined;
}

/** A place where a mapping key without `?` may have started. There is at most one on each flow level. */
interface SimpleKey {
  possible: boolean;
  /** False when the parser may take the token without waiting for a `:`. */
  awaited: boolean;
  /** In this place only a key makes sense, so that a missing `:` is an error. */
  required: boolean;
  /** How many tokens come before the one that starts the key. */
  tokenNumber: number;
  position: number;
  line: number;
  column: number;
}

/** A `:` must follow within so many characters after the start of a key. */
const MAX_KEY_LENGTH = 1024;
/** Consumed tokens are dropped from the queue in groups of this size. */
const CONSUMED_TOKENS = 1024;

const NAME = /[\w-]*/y;
const VERSION = /\d{0,3}/y;
const URI = /[\w;/?:@&=+$,.!~*'()[\]-]*/y;

/**
 * Reads tokens one by one, and only as far ahead as go-yaml does, so that the first error is the same.
 *
 * A document has very many tokens and possible keys, so their objects are used again and again.
 */
export class Scanner extends ScalarReader {
  /** Queue of the tokens from `head` up to `tail`. The others are free. */
  private readonly tokens: Token[] = [];
  private head = 0;
  private tail = 0;
  /** How many tokens the parser has taken. */
  private taken = 0;
  private headIsFinal = false;

  private flowLevel = 0;
  /** Column of the current block collection, and of the ones around it. */
  private indent = -1;
  private readonly indents: number[] = [];
  /** The last possible key on each flow level, and on the current one. */
  private readonly keys: SimpleKey[] = [];
  private key: SimpleKey = this.keyOnLevel(0, -1);
  private keyAllowed = true;

  /** The next token, which stays in the queue. The object is valid until `peek` is called after `skip`. */
  peek(): Readonly<Token> {
    if (!this.headIsFinal) this.finishHead();
    return this.tokens[this.head] as Token;
  }

  /** Takes the token that `peek` returned. */
  skip(): void {
    this.headIsFinal = false;
    this.taken++;
    this.head++;
    if (this.head === this.tail) {
      this.head = this.tail = 0;
    } else if (this.head === CONSUMED_TOKENS) {
      this.tokens.push(...this.tokens.splice(0, this.head));
      this.tail -= this.head;
      this.head = 0;
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Token queue and simple keys

  /** Scans until it is known whether the token at the head starts a key: `block-mapping-start` would precede it. */
  private finishHead(): void {
    while (this.head === this.tail || this.mayStartKey(this.tokens[this.head]?.key)) this.fetchToken();
    this.headIsFinal = true;
  }

  private mayStartKey(key: SimpleKey | undefined): boolean {
    return key?.tokenNumber === this.taken && key.awaited && this.isStillPossible(key);
  }

  private append(
    type: TokenType,
    line: number,
    value = '',
    suffix = '',
    plain = false,
    key: SimpleKey | undefined = undefined,
  ): void {
    const token = this.tokens[this.tail];
    if (token === undefined) {
      this.tokens.push({ type, line, value, suffix, plain, key });
    } else {
      token.type = type;
      token.line = line;
      token.value = value;
      token.suffix = suffix;
      token.plain = plain;
      token.key = key;
    }
    this.tail++;
  }

  /** Puts a token in front of the one with this number, or at the end when that is already taken. */
  private insert(tokenNumber: number, type: TokenType, line: number): void {
    this.append(type, line);
    const index = this.head + tokenNumber - this.taken;
    if (index < this.head) return;
    const { tokens } = this;
    const token = tokens[this.tail - 1] as Token;
    for (let i = this.tail - 1; i > index; i--) tokens[i] = tokens[i - 1] as Token;
    tokens[index] = token;
  }

  private nextTokenNumber(): number {
    return this.taken + this.tail - this.head;
  }

  /** Forgets about keys on a flow level. go-yaml still gives a number to the key that is not there. */
  private keyOnLevel(level: number, tokenNumber: number): SimpleKey {
    this.keys[level] ??= {
      possible: false,
      awaited: false,
      required: false,
      tokenNumber,
      position: 0,
      line: 0,
      column: 0,
    };
    const key = this.keys[level];
    key.possible = key.awaited = false;
    key.tokenNumber = tokenNumber;
    return key;
  }

  /** Remembers that the next token may start a key, if one is allowed here. */
  private startKey(): SimpleKey | undefined {
    if (!this.keyAllowed) return undefined;
    this.dropKey();
    const { key } = this;
    key.possible = key.awaited = true;
    key.tokenNumber = this.nextTokenNumber();
    key.position = this.position;
    key.line = this.line;
    key.column = this.column();
    key.required = this.flowLevel === 0 && this.indent === key.column;
    return key;
  }

  private dropKey(): void {
    const { key } = this;
    if (!key.possible) return;
    if (key.required) throw this.error("could not find expected ':'");
    key.possible = key.awaited = false;
  }

  /** A key must be on one line and not too long. */
  private isStillPossible(key: SimpleKey): boolean {
    if (!key.possible) return false;
    const isNear =
      this.position - key.position <= MAX_KEY_LENGTH ||
      countCharacters(this.text, key.position, this.position, MAX_KEY_LENGTH) <= MAX_KEY_LENGTH;
    if (key.line === this.line && isNear) return true;
    if (key.required) throw this.error("could not find expected ':'");
    key.possible = false;
    return false;
  }

  /** Starts a block collection when the column is further to the right than the current one. */
  private rollIndent(
    column: number,
    tokenNumber: number,
    type: 'block-mapping-start' | 'block-sequence-start',
    line: number,
  ): void {
    if (this.flowLevel > 0 || this.indent >= column) return;
    this.indents.push(this.indent);
    this.indent = column;
    this.insert(tokenNumber, type, line);
  }

  /** Ends the block collections that are further to the right than the column. */
  private unrollIndent(column: number): void {
    if (this.flowLevel > 0) return;
    while (this.indent > column) {
      this.append('block-end', this.line);
      this.indent = this.indents.pop() ?? -1;
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Tokens

  private fetchToken(): void {
    this.skipToToken();
    this.unrollIndent(this.column());
    this.need(4);
    const c = this.code();
    if (c === NUL) this.fetchStreamEnd();
    else if (c === PERCENT && this.position === this.lineStart) this.fetchDirective();
    else if (this.isDocumentIndicator()) {
      this.fetchDocumentIndicator(c === MINUS ? 'document-start' : 'document-end');
    } else this.fetchInDocument(c);
  }

  private fetchInDocument(c: number): void {
    switch (c) {
      case OPEN_BRACKET:
        this.fetchFlowStart('flow-sequence-start');
        break;
      case OPEN_BRACE:
        this.fetchFlowStart('flow-mapping-start');
        break;
      case CLOSE_BRACKET:
        this.fetchFlowEnd('flow-sequence-end');
        break;
      case CLOSE_BRACE:
        this.fetchFlowEnd('flow-mapping-end');
        break;
      case COMMA:
        this.dropKey();
        this.keyAllowed = true;
        this.fetchIndicator('flow-entry');
        break;
      case ASTERISK:
        this.fetchAnchor('alias');
        break;
      case AMPERSAND:
        this.fetchAnchor('anchor');
        break;
      case EXCLAMATION_MARK:
        this.fetchTag();
        break;
      case SINGLE_QUOTE:
      case DOUBLE_QUOTE:
        this.fetchQuoted(c);
        break;
      default:
        if (c === MINUS && isBlankOrEnd(this.code(1))) this.fetchBlockEntry();
        else if (c === QUESTION_MARK && this.isIndicatorHere()) this.fetchKey();
        else if (c === COLON && this.isIndicatorHere()) this.fetchValue();
        else if ((c === PIPE || c === GREATER_THAN) && this.flowLevel === 0) this.fetchBlockScalar();
        else if ('\t%@`|>'.includes(String.fromCharCode(c))) {
          throw this.error('found character that cannot start any token');
        } else this.fetchPlain();
    }
  }

  /** `?` and `:` are indicators anywhere in a flow collection, but only in front of a blank in a block. */
  private isIndicatorHere(): boolean {
    return this.flowLevel > 0 || isBlankOrEnd(this.code(1));
  }

  /** Skips blanks, comments and line breaks. */
  private skipToToken(): void {
    for (;;) {
      this.need(1);
      this.skipByteOrderMark();
      let c = this.code();
      // A tab may not take part in the indentation of a block.
      while (c === SPACE || (c === TAB && (this.flowLevel > 0 || !this.keyAllowed))) {
        this.position++;
        this.need(1);
        c = this.code();
      }
      if (c === HASH) this.skipComment();
      this.need(2);
      if (this.readBreak() === '') return;
      if (this.flowLevel === 0) this.keyAllowed = true;
    }
  }

  private fetchIndicator(type: TokenType): void {
    this.append(type, this.line);
    this.position++;
  }

  private endBlocks(): void {
    this.unrollIndent(-1);
    this.dropKey();
    this.keyAllowed = false;
  }

  private fetchStreamEnd(): void {
    if (this.position !== this.lineStart) {
      this.lineStart = this.position;
      this.line++;
    }
    this.endBlocks();
    this.append('stream-end', this.line);
  }

  private fetchDocumentIndicator(type: 'document-start' | 'document-end'): void {
    this.endBlocks();
    this.append(type, this.line);
    this.position += 3;
  }

  private fetchFlowStart(type: 'flow-sequence-start' | 'flow-mapping-start'): void {
    const key = this.startKey();
    this.flowLevel++;
    this.key = this.keyOnLevel(this.flowLevel, this.nextTokenNumber());
    this.keyAllowed = true;
    this.append(type, this.line, '', '', false, key);
    this.position++;
  }

  private fetchFlowEnd(type: 'flow-sequence-end' | 'flow-mapping-end'): void {
    this.dropKey();
    const outer = this.keys[this.flowLevel - 1];
    if (outer !== undefined) {
      this.flowLevel--;
      // go-yaml finds keys by token number. It gives the number of the bracket to the empty key inside too, and forgets
      // both here, so that `[]: a` is the document `[]`.
      if (this.key.tokenNumber === outer.tokenNumber) outer.awaited = false;
      this.key = outer;
    }
    this.keyAllowed = false;
    this.fetchIndicator(type);
  }

  private fetchBlockEntry(): void {
    // In a flow collection, the parser reports the error.
    if (this.flowLevel === 0) {
      if (!this.keyAllowed) throw this.error('block sequence entries are not allowed in this context');
      this.rollIndent(this.column(), this.nextTokenNumber(), 'block-sequence-start', this.line);
    }
    this.dropKey();
    this.keyAllowed = true;
    this.fetchIndicator('block-entry');
  }

  private fetchKey(): void {
    if (this.flowLevel === 0) {
      if (!this.keyAllowed) throw this.error('mapping keys are not allowed in this context');
      this.rollIndent(this.column(), this.nextTokenNumber(), 'block-mapping-start', this.line);
    }
    this.dropKey();
    this.keyAllowed = this.flowLevel === 0;
    this.fetchIndicator('key');
  }

  private fetchValue(): void {
    const { key } = this;
    if (this.isStillPossible(key)) {
      this.insert(key.tokenNumber, 'key', key.line);
      this.rollIndent(key.column, key.tokenNumber, 'block-mapping-start', key.line);
      key.possible = key.awaited = false;
      this.keyAllowed = false;
    } else {
      if (this.flowLevel === 0) {
        if (!this.keyAllowed) throw this.error('mapping values are not allowed in this context');
        this.rollIndent(this.column(), this.nextTokenNumber(), 'block-mapping-start', this.line);
      }
      this.keyAllowed = this.flowLevel === 0;
    }
    this.fetchIndicator('value');
  }

  private fetchAnchor(type: 'alias' | 'anchor'): void {
    const key = this.startKey();
    this.keyAllowed = false;
    this.position++;
    const value = this.readRun(NAME);
    const c = this.code();
    if (value === '' || !(isBlankOrEnd(c) || '?:,]}%@`'.includes(String.fromCharCode(c)))) {
      throw this.error('did not find expected alphabetic or numeric character');
    }
    this.append(type, this.line, value, '', false, key);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Directives and tags

  private fetchDirective(): void {
    this.endBlocks();
    const { line } = this;
    this.position++;
    const name = this.readRun(NAME);
    if (name === '') throw this.error('could not find expected directive name');
    if (!isBlankOrEnd(this.code())) throw this.error('found unexpected non-alphabetical character');
    let type: TokenType;
    let value: string;
    let suffix = '';
    if (name === 'YAML') {
      type = 'version-directive';
      this.skipBlanks();
      const major = this.readVersionNumber();
      if (this.code() !== DOT) throw this.error("did not find expected digit or '.' character");
      this.position++;
      value = `${major}.${this.readVersionNumber()}`;
    } else if (name === 'TAG') {
      type = 'tag-directive';
      this.skipBlanks();
      value = this.readTagHandle(true);
      this.need(1);
      if (!isBlank(this.code())) throw this.error('did not find expected whitespace');
      this.skipBlanks();
      suffix = this.readTagUri('');
      if (!isBlankOrEnd(this.code())) throw this.error('did not find expected whitespace or line break');
    } else {
      throw this.error('found unknown directive name');
    }
    if (!this.skipRestOfLine()) throw this.error('did not find expected comment or line break');
    this.append(type, line, value, suffix);
  }

  private readVersionNumber(): number {
    const digits = this.readRun(VERSION);
    if (digits.length > 2) throw this.error('found extremely long version number');
    if (digits === '') throw this.error('did not find expected version number');
    return Number(digits);
  }

  private fetchTag(): void {
    const key = this.startKey();
    this.keyAllowed = false;
    const { line } = this;
    let handle = '';
    let suffix: string;
    this.need(2);
    if (this.code(1) === LESS_THAN) {
      this.position += 2;
      suffix = this.readTagUri('');
      if (this.code() !== GREATER_THAN) throw this.error("did not find the expected '>'");
      this.position++;
    } else {
      handle = this.readTagHandle(false);
      if (handle.length > 1 && handle.endsWith('!')) {
        suffix = this.readTagUri('');
      } else {
        // It was not a handle but the start of the tag.
        suffix = this.readTagUri(handle);
        handle = '!';
        if (suffix === '') [handle, suffix] = ['', '!'];
      }
    }
    this.need(1);
    if (!isBlankOrEnd(this.code())) throw this.error('did not find expected whitespace or line break');
    this.append('tag', line, handle, suffix, false, key);
  }

  private readTagHandle(isDirective: boolean): string {
    this.need(1);
    if (this.code() !== EXCLAMATION_MARK) throw this.error("did not find expected '!'");
    this.position++;
    const handle = `!${this.readRun(NAME)}`;
    if (this.code() === EXCLAMATION_MARK) {
      this.position++;
      return `${handle}!`;
    }
    if (isDirective && handle !== '!') throw this.error("did not find expected '!'");
    return handle;
  }

  /** Reads the rest of a tag. `head` is what was already read of it, with the leading `!`. */
  private readTagUri(head: string): string {
    let uri = head.slice(1);
    let isEmpty = head === '';
    for (;;) {
      const run = this.readRun(URI);
      uri += run;
      if (run !== '') isEmpty = false;
      if (this.code() !== PERCENT) break;
      uri += this.readUriEscapes();
      isEmpty = false;
    }
    if (isEmpty) throw this.error('did not find expected tag URI');
    return uri;
  }

  /** Reads one character written as `%` sequences. All that matters about others than ASCII is that they are there. */
  private readUriEscapes(): string {
    let char = '';
    for (let left = 1; left > 0; left--) {
      this.need(3);
      const digits = /^%([0-9a-fA-F]{2})/.exec(this.text.slice(this.position, this.position + 3))?.[1];
      if (digits === undefined) throw this.error('did not find URI escaped octet');
      const octet = Number.parseInt(digits, 16);
      if (char === '') {
        left =
          octet < 0x80 ? 1 : octet < 0xc0 ? 0 : octet < 0xe0 ? 2 : octet < 0xf0 ? 3 : octet < 0xf8 ? 4 : 0;
        if (left === 0) throw this.error('found an incorrect leading UTF-8 octet');
        char = octet < 0x80 ? String.fromCharCode(octet) : '\ufffd';
      } else if (octet >> 6 !== 2) {
        throw this.error('found an incorrect trailing UTF-8 octet');
      }
      this.position += 3;
    }
    return char;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Scalars

  private fetchPlain(): void {
    const { line } = this;
    const key = this.startKey();
    const value = this.readPlain(this.flowLevel > 0, this.indent + 1);
    this.keyAllowed = this.isBeforeBreak;
    this.append('scalar', line, value, '', true, key);
  }

  private fetchQuoted(quote: number): void {
    const { line } = this;
    const key = this.startKey();
    this.keyAllowed = false;
    this.append('scalar', line, this.readQuoted(quote), '', false, key);
  }

  private fetchBlockScalar(): void {
    const { line } = this;
    this.dropKey();
    this.keyAllowed = true;
    this.append('scalar', line, this.readBlockScalar(this.indent));
  }
}
