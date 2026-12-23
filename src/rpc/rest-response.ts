/** Writes the results of gRPC methods as responses to REST requests, byte for byte like the original's gateway. */
import { hash } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, STATUS_CODES } from 'node:http';
import type { Writable } from 'node:stream';
import { errorMessage } from '../errors.ts';
import { isObject, type JsonObject, stringifyJson } from '../json/index.ts';
import { canceled, type ServerCall } from './call.ts';
import { toJson, valueToJson } from './codec.ts';
import { compressedBody } from './compression.ts';
import { FieldMask } from './field-mask.ts';
import { encodeMessage, writeTo } from './frames.ts';
import { type MessageType, type MethodType, messageType } from './schema.ts';
import { type CallStatus, RpcError, Status, type StatusDetail } from './status.ts';
import { queryValue } from './url.ts';

/** Sets headers of a response before it is sent. `message` is missing when the method streams. */
export type ResponseHook = (response: ServerResponse, call: ServerCall, message?: object) => void;

/** One request and the call that answers it. */
export interface RestExchange {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly method: MethodType;
  readonly call: ServerCall;
  /** Compress the body when the client accepts it. */
  readonly gzip: boolean;
  readonly onResponse: ResponseHook | undefined;
}

/** Writes the messages of a method and its status. */
export interface RestWriter {
  /** Resolves when there is room for the next message. */
  send(message: object): Promise<void>;
  end(status: CallStatus): void;
}

const APPLICATIONS = '/application.ApplicationService';

/** Methods whose response can be reduced with the query parameter `fields`. */
const MASKED = new Set([`${APPLICATIONS}/ManagedResources`, '/project.ProjectService/List']);

/** Methods that do not repeat an event for the same object, with the field that has the object. */
const WATCHED: Readonly<Record<string, string>> = {
  [`${APPLICATIONS}/Watch`]: 'application',
  '/applicationset.ApplicationSetService/Watch': 'applicationSet',
};

/** The writer that fits the method and the request. */
export function restWriter(exchange: RestExchange): RestWriter {
  const { method, request } = exchange;
  if (method.path === `${APPLICATIONS}/PodLogs` && queryValue(request, 'download') === 'true')
    return new LogFile(exchange);
  if (method.isServerStream) return new MessageStream(exchange);
  return method.path === `${APPLICATIONS}/List` ? new ApplicationList(exchange) : new SingleMessage(exchange);
}

/** Answers a request that never reaches the method. */
export const refuse = (exchange: RestExchange, status: CallStatus): void => new Output(exchange).fail(status);

/** What all writers do. */
class Output {
  readonly exchange: RestExchange;
  #body: Writable | undefined;

  constructor(exchange: RestExchange) {
    this.exchange = exchange;
  }

  get isStarted(): boolean {
    return this.#body !== undefined;
  }

  /** Sends the headers. The body is written to {@link write}. */
  start(
    status: number,
    headers: Record<string, string>,
    { gzip = this.exchange.gzip, isLive = false, hasMessage = false } = {},
  ): void {
    const { request, response, call } = this.exchange;
    for (const [name, values] of call.headers) response.setHeader(`grpc-metadata-${name}`, [...values]);
    // The original gets this one from its own gRPC server, unless that only sends a status.
    if (hasMessage || !call.headers.isEmpty)
      response.setHeader('grpc-metadata-content-type', 'application/grpc');
    this.#body = gzip ? compressedBody(request, response, { isLive }) : response;
    response.writeHead(status, headers);
  }

  write(text: string): Promise<void> {
    return writeTo(this.#body ?? this.exchange.response, text);
  }

  end(text = ''): void {
    const { response } = this.exchange;
    if (!response.destroyed) (this.#body ?? response).end(text);
  }

  /** Lets the hook set headers. */
  runHook(message?: object): void {
    const { onResponse, response, call } = this.exchange;
    try {
      onResponse?.(response, call, message);
    } catch (error) {
      throw new RpcError(Status.Unknown, errorMessage(error), { cause: error });
    }
  }

  /** Ends a response with an error. It can only be sent when nothing else was. */
  fail({ code, message, details }: CallStatus): void {
    if (this.isStarted) {
      this.exchange.response.destroy();
      return;
    }
    const body = {
      ...(message !== '' && { error: message }),
      ...(code !== 0 && { code }),
      ...(message !== '' && { message }),
      ...detailsJson(details),
    };
    this.start(httpStatusOf(code), JSON_TYPE);
    this.end(objectJson(body));
  }
}

const JSON_TYPE = { 'content-type': 'application/json' };

/** One message as JSON. */
class SingleMessage implements RestWriter {
  readonly #output: Output;

  constructor(exchange: RestExchange) {
    this.#output = new Output(exchange);
  }

  async send(message: object): Promise<void> {
    const { method, request } = this.#output.exchange;
    const json = encodeMessage(() => toJson(method.response, message));
    const mask = MASKED.has(method.path) ? FieldMask.of(request) : undefined;
    this.#output.runHook(message);
    this.#output.start(200, JSON_TYPE, { hasMessage: true });
    this.#output.end(mask === undefined ? json : mask.apply(json));
  }

  end(status: CallStatus): void {
    if (status.code !== Status.OK) this.#output.fail(status);
  }
}

/** How often an event stream without events gets a sign of life. */
const KEEP_ALIVE_INTERVAL = 15_000;

/** A stream of messages: one JSON object per line, or server-sent events. */
class MessageStream implements RestWriter {
  readonly #output: Output;
  readonly #mask: FieldMask | undefined;
  readonly #isEvents: boolean;
  readonly #keepAlive: NodeJS.Timeout | undefined;
  /** Digests of what was sent last for an object. */
  readonly #last = new Map<unknown, string>();

  constructor(exchange: RestExchange) {
    this.#output = new Output(exchange);
    this.#mask = FieldMask.of(exchange.request);
    this.#isEvents = exchange.request.headers.accept === 'text/event-stream';
    if (this.#isEvents) this.#keepAlive = setInterval(() => this.#sendSignOfLife(), KEEP_ALIVE_INTERVAL);
  }

  async send(message: object): Promise<void> {
    const { method } = this.#output.exchange;
    const json = encodeMessage(() => this.#format('result', toJson(method.response, message)));
    if (this.#isRepeated(message as JsonObject, json)) return;
    this.#start(200, true);
    await this.#output.write(`${json}\n`);
  }

  end(status: CallStatus): void {
    clearInterval(this.#keepAlive);
    if (this.#output.exchange.response.destroyed) return;
    const { code, message, details } = status;
    const httpStatus = httpStatusOf(code);
    this.#start(httpStatus);
    if (code === Status.OK) {
      this.#output.end();
      return;
    }
    const error = {
      grpc_code: code,
      http_code: httpStatus,
      ...(message !== '' && { message }),
      http_status: STATUS_CODES[httpStatus] ?? '',
      ...detailsJson(details),
    };
    this.#output.end(this.#format('error', objectJson(error)));
  }

  #start(status: number, hasMessage = false): void {
    if (this.#output.isStarted) return;
    this.#output.runHook();
    if (this.#isEvents) {
      const headers = { 'content-type': 'text/event-stream', 'x-content-type-options': 'nosniff' };
      this.#output.start(status, headers, { gzip: false, hasMessage });
    } else {
      this.#output.start(status, JSON_TYPE, { isLive: true, hasMessage });
    }
  }

  #format(name: string, json: string): string {
    const object = `{"${name}":${json}}`;
    const text = this.#mask === undefined ? object : this.#mask.apply(object);
    return this.#isEvents ? `data: ${text} \n\n` : text;
  }

  #isRepeated(event: JsonObject, json: string): boolean {
    const field = WATCHED[this.#output.exchange.method.path];
    if (field === undefined) return false;
    const watched = event[field];
    const metadata = isObject(watched) ? watched.metadata : undefined;
    const name = isObject(metadata) ? metadata.name : undefined;
    const digest = hash('sha256', json, 'base64');
    const isSame = this.#last.get(name) === digest;
    this.#last.set(name, digest);
    return isSame;
  }

  #sendSignOfLife(): void {
    const { response } = this.#output.exchange;
    // A client that does not read what it has gets no more.
    if (response.destroyed || response.writableNeedDrain) return;
    this.#start(200);
    // Clients ignore lines that start with a colon.
    response.write(':\n');
  }
}

/** The logs of a pod as a text file. */
class LogFile implements RestWriter {
  readonly #output: Output;
  #isComplete = false;

  constructor(exchange: RestExchange) {
    this.#output = new Output(exchange);
  }

  async send(message: object): Promise<void> {
    this.#start();
    const { content, last } = message as { content?: string; last?: boolean };
    if (last === true) {
      this.#isComplete = true;
      throw canceled();
    }
    await this.#output.write(`${content ?? ''}\n`);
  }

  end({ code, message }: CallStatus): void {
    if (this.#output.exchange.response.destroyed) return;
    this.#start();
    const isFailed = code !== Status.OK && !this.#isComplete;
    this.#output.end(isFailed ? new RpcError(code, message).message : '');
  }

  #start(): void {
    if (this.#output.isStarted) return;
    const headers = {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment;filename="${logFileName(this.#output.exchange.request)}.log"`,
    };
    this.#output.start(200, headers, { isLive: true });
  }
}

const LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const isLabel = (name: string): boolean => name.length < 64 && LABEL.test(name);
/** Names of Deployments and the like may have dots. */
const isSubdomain = (name: string): boolean =>
  name.length <= 253 && name.split('.').every((part) => LABEL.test(part));

function logFileName(request: IncomingMessage): string {
  const [namespace = '', pod = '', resource = '', container = ''] = [
    'namespace',
    'podName',
    'resourceName',
    'container',
  ].map((name) => queryValue(request, name));
  const isValid =
    isLabel(namespace) && isLabel(container) && (pod === '' ? isSubdomain(resource) : isLabel(pod));
  return isValid ? `${namespace}-${pod === '' ? resource : pod}-${container}` : 'log';
}

/** Fields of an application that can be selected. The user interface needs only few, and lists can be long. */
const APPLICATION_FIELDS = [
  'metadata.annotations',
  'metadata.creationTimestamp',
  'metadata.deletionTimestamp',
  'metadata.labels',
  'metadata.name',
  'metadata.namespace',
  'operation.sync',
  'spec',
  'spec.destination',
  'spec.project',
  'spec.source',
  'spec.sourceHydrator',
  'spec.sources',
  'spec.syncPolicy',
  'status.health',
  'status.operationState.finishedAt',
  'status.operationState.operation.sync',
  'status.operationState.phase',
  'status.operationState.startedAt',
  'status.resources',
  'status.sourceHydrator',
  'status.summary',
  'status.sync.revision',
  'status.sync.status',
];

/** A list of applications. It is written in parts, because it can be longer than a string may be. */
class ApplicationList implements RestWriter {
  readonly #output: Output;

  constructor(exchange: RestExchange) {
    this.#output = new Output(exchange);
  }

  async send(message: object): Promise<void> {
    const { metadata, items } = message as { metadata?: object; items?: readonly object[] | null };
    const mask = FieldMask.of(this.#output.exchange.request);
    const fields = mask === undefined ? undefined : selectFields(mask);
    const list = encodeMessage(() => toJson(messageType('meta.v1.ListMeta'), metadata ?? {}));
    this.#output.runHook(message);
    this.#output.start(200, JSON_TYPE, { hasMessage: true });
    await this.#output.write(`{"metadata":${list}\n,"items":`);
    if (!items?.length) {
      this.#output.end('null}');
      return;
    }
    const type = messageType('v1alpha1.Application');
    for (const [i, item] of items.entries()) {
      const json = encodeMessage(() =>
        fields === undefined ? toJson(type, item) : fieldsJson(type, item, fields),
      );
      await this.#output.write(`${i === 0 ? '[' : ','}${json}\n`);
    }
    this.#output.end(']}');
  }

  end(status: CallStatus): void {
    if (status.code !== Status.OK) this.#output.fail(status);
  }
}

/** The selected fields without those that are part of another selected field. */
function selectFields(mask: FieldMask): string[][] {
  const selected = APPLICATION_FIELDS.filter((field) => mask.has(`items.${field}`) !== mask.isExclusion);
  return selected
    .filter((field) => !selected.some((other) => field.startsWith(`${other}.`)))
    .map((field) => field.split('.'));
}

interface JsonTree extends Map<string, JsonTree | string> {}

function fieldsJson(type: MessageType, application: object, fields: readonly string[][]): string {
  const root: JsonTree = new Map();
  for (const path of fields) {
    const json = applicationField(type, application, path);
    if (json === undefined) continue;
    let tree = root;
    for (const name of path.slice(0, -1)) {
      const known = tree.get(name);
      const next: JsonTree = known instanceof Map ? known : new Map();
      tree.set(name, next);
      tree = next;
    }
    tree.set(path.at(-1) ?? '', json);
  }
  return treeJson(root);
}

function applicationField(
  type: MessageType,
  application: object,
  path: readonly string[],
): string | undefined {
  const json = valueToJson(type, application, path);
  const name = path.join('.');
  if (name === 'status.resources') return json === 'null' ? undefined : json;
  // The user interface only wants to know whether there is one, and it can be long.
  if (name === 'status.operationState.operation.sync') return (json ?? 'null') === 'null' ? undefined : '{}';
  return json;
}

const treeJson = (tree: JsonTree): string =>
  `{${[...tree].map(([name, value]) => `"${name}":${typeof value === 'string' ? value : treeJson(value)}`).join(',')}}`;

const HTTP_STATUS: Readonly<Record<number, number>> = {
  [Status.OK]: 200,
  [Status.Canceled]: 408,
  [Status.InvalidArgument]: 400,
  [Status.DeadlineExceeded]: 504,
  [Status.NotFound]: 404,
  [Status.AlreadyExists]: 409,
  [Status.PermissionDenied]: 403,
  [Status.Unauthenticated]: 401,
  [Status.ResourceExhausted]: 429,
  [Status.FailedPrecondition]: 400,
  [Status.Aborted]: 409,
  [Status.OutOfRange]: 400,
  [Status.Unimplemented]: 501,
  [Status.Unavailable]: 503,
};

/** The HTTP status for a gRPC status. */
const httpStatusOf = (code: number): number => HTTP_STATUS[code] ?? 500;

function detailsJson(details: readonly StatusDetail[]): { details?: string[] } {
  if (details.length === 0) return {};
  return {
    details: details.map(({ typeUrl, value }) =>
      objectJson({
        ...(typeUrl !== '' && { type_url: typeUrl }),
        ...(value.length > 0 && { value: Buffer.from(value).toString('base64') }),
      }),
    ),
  };
}

/** The JSON of an object with its keys in this order. Lists hold JSON texts. */
const objectJson = (object: Record<string, string | number | string[]>): string =>
  `{${Object.entries(object)
    .map(
      ([name, value]) => `"${name}":${Array.isArray(value) ? `[${value.join(',')}]` : stringifyJson(value)}`,
    )
    .join(',')}}`;
