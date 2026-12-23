/** RESP2, the protocol of Redis: writes commands and reads replies. */
import { ArgoError } from '../errors.ts';

/** A reply. Bulk strings are bytes; an error inside an array is a value. */
export type Reply = Buffer | string | number | null | RedisReplyError | Reply[];

/** Part of a command. Texts are sent as UTF-8. */
export type CommandArgument = string | Uint8Array;

/** What Redis says when it refuses a command. */
export class RedisReplyError extends ArgoError {
  /** First word of the message, such as `READONLY` or `WRONGPASS`. */
  readonly kind: string;

  constructor(message: string) {
    // Redis repeats the arguments of a command that it does not know, and those may be secrets.
    const text = message.replace(/, with args beginning with:.*/s, '');
    super('UNAVAILABLE', text);
    this.name = 'RedisReplyError';
    this.kind = /^\S*/.exec(text)?.[0] ?? '';
  }
}

/** Encodes a command. Neighbouring texts are joined, so that a command is written in few pieces. */
export function encodeCommand(args: readonly CommandArgument[]): CommandArgument[] {
  const parts: CommandArgument[] = [];
  let text = `*${args.length}\r\n`;
  for (const arg of args) {
    if (typeof arg === 'string') {
      text += `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`;
    } else {
      parts.push(`${text}$${arg.byteLength}\r\n`, arg);
      text = '\r\n';
    }
  }
  parts.push(text);
  return parts;
}

const LF = 0x0a;
const CR = 0x0d;
const MAX_LINE = 64 * 1024;
const MAX_DEPTH = 8;
/** What an element of an array counts for besides its text, so that small ones are limited too. */
const ELEMENT_SIZE = 32;

const invalid = (detail: string): ArgoError =>
  new ArgoError('UNAVAILABLE', `invalid reply from Redis: ${detail}`);

/** Reads replies from data that arrives in any pieces. */
export class ReplyParser {
  readonly #onReply: (reply: Reply) => void;
  readonly #maxSize: number;
  /** Arrays that are not complete, the outermost first. */
  readonly #arrays: { readonly items: Reply[]; missing: number }[] = [];
  /** Start of a line whose end has not arrived. */
  #line: Buffer[] = [];
  #lineLength = 0;
  /** A bulk string that is not complete; `missing` includes the line break after it. */
  #bulk: { readonly parts: Buffer[]; missing: number } | undefined;
  /** Size of the current reply so far. */
  #size = 0;

  /** @param maxSize Largest size of a reply in bytes. */
  constructor(onReply: (reply: Reply) => void, maxSize: number) {
    this.#onReply = onReply;
    this.#maxSize = maxSize;
  }

  /** Takes the next piece. Throws UNAVAILABLE for anything that is not a valid reply; nothing can follow then. */
  push(chunk: Buffer): void {
    let at = 0;
    while (at < chunk.length)
      at = this.#bulk ? this.#readBulk(this.#bulk, chunk, at) : this.#readLine(chunk, at);
  }

  #grow(size: number): void {
    this.#size += size;
    if (this.#size > this.#maxSize) throw invalid(`it is larger than ${this.#maxSize} bytes`);
  }

  #readLine(chunk: Buffer, at: number): number {
    const lineFeed = chunk.indexOf(LF, at);
    const end = lineFeed === -1 ? chunk.length : lineFeed + 1;
    let line = chunk.subarray(at, end);
    this.#lineLength += line.length;
    if (this.#lineLength > MAX_LINE) throw invalid('a line is too long');
    if (lineFeed === -1) {
      this.#line.push(line);
      return end;
    }
    this.#lineLength = 0;
    if (this.#line.length > 0) {
      line = Buffer.concat([...this.#line, line]);
      this.#line = [];
    }
    if (line.length < 3 || line[line.length - 2] !== CR) throw invalid('a line does not end properly');
    this.#grow(ELEMENT_SIZE + line.length);
    const reply = this.#parseLine(
      String.fromCharCode(line[0] ?? 0),
      line.toString('utf8', 1, line.length - 2),
    );
    if (reply !== undefined) this.#deliver(reply);
    return end;
  }

  /** The reply in a line, or `undefined` when more belongs to it. */
  #parseLine(type: string, text: string): Reply | undefined {
    switch (type) {
      case '+':
        return text;
      case '-':
        return new RedisReplyError(text);
      case ':':
        if (!/^[+-]?\d{1,19}$/.test(text)) throw invalid('a number is malformed');
        return Number(text);
      case '$':
        return this.#startBulk(readLength(text));
      case '*':
        return this.#startArray(readLength(text));
      default:
        throw invalid('the type is unknown');
    }
  }

  #startBulk(length: number): null | undefined {
    if (length === -1) return null;
    this.#grow(length);
    this.#bulk = { parts: [], missing: length + 2 };
    return undefined;
  }

  #startArray(length: number): null | [] | undefined {
    if (length === -1) return null;
    if (length === 0) return [];
    if (this.#arrays.length === MAX_DEPTH) throw invalid('it is nested too deeply');
    if (length * ELEMENT_SIZE > this.#maxSize) throw invalid(`it is larger than ${this.#maxSize} bytes`);
    this.#arrays.push({ items: [], missing: length });
    return undefined;
  }

  #readBulk(bulk: { readonly parts: Buffer[]; missing: number }, chunk: Buffer, at: number): number {
    const part = chunk.subarray(at, at + bulk.missing);
    bulk.parts.push(part);
    bulk.missing -= part.length;
    if (bulk.missing === 0) {
      const bytes = bulk.parts.length === 1 ? part : Buffer.concat(bulk.parts);
      if (bytes[bytes.length - 2] !== CR || bytes[bytes.length - 1] !== LF)
        throw invalid('a text does not end properly');
      this.#bulk = undefined;
      this.#deliver(bytes.subarray(0, -2));
    }
    return at + part.length;
  }

  /** Adds an element to the innermost array. What is complete goes to the caller. */
  #deliver(reply: Reply): void {
    let value = reply;
    for (;;) {
      const parent = this.#arrays.at(-1);
      if (!parent) break;
      parent.items.push(value);
      if (--parent.missing > 0) return;
      this.#arrays.pop();
      value = parent.items;
    }
    this.#size = 0;
    this.#onReply(value);
  }
}

function readLength(text: string): number {
  if (!/^(-1|\d{1,10})$/.test(text)) throw invalid('a length is malformed');
  return Number(text);
}
