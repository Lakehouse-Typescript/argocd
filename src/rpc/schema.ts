/**
 * The messages and services of Argo CD's gRPC API, read from `assets/rpc-schema.json`.
 *
 * The file is generated from the original's Go code, so it has what the .proto files do not say: the JSON names,
 * which empty fields are left out of the JSON, and which types have a JSON format of their own.
 */
import { readFileSync } from 'node:fs';
import { ArgoError } from '../errors.ts';
import type { Services } from './services.ts';

/** How a value is sent and what it looks like in JSON. */
export type Kind =
  | 'string'
  | 'bool'
  | 'int32'
  | 'int64'
  | 'uint64'
  | 'bytes'
  /** `metav1.Time`: a text in RFC 3339 with whole seconds. */
  | 'time'
  /** `metav1.MicroTime`: the same with microseconds. */
  | 'microtime'
  /** `intstr.IntOrString`: a number or a text. */
  | 'intstr'
  /** Any JSON value; it is sent as JSON text. */
  | 'raw'
  | 'message'
  /** `v1alpha1.ResourceOverride`: a message whose JSON format has YAML texts for some fields. */
  | 'override'
  /** `v1alpha1.ApplicationSourcePluginParameter`: a message whose lists can be present and empty. */
  | 'parameter'
  | 'list'
  | 'map';

/** The type of a field, or of the items of a list or map. */
export interface TypeRef {
  readonly kind: Kind;
  /** True when the Go code can tell a missing value from an empty one. */
  readonly isPointer: boolean;
  /** Name of the Go type, for error messages. */
  readonly goType: string;
  /** Set for everything that is sent as a nested message, also for times, `intstr` and `raw`. */
  readonly message: MessageType | undefined;
  /** Set for lists and maps. The keys of maps are texts. */
  readonly item: TypeRef | undefined;
}

/** One field of a message. */
export interface FieldType {
  /** Name in JSON. Empty when the fields of the nested message belong to the outer JSON object. */
  readonly name: string;
  /** Name in the .proto file, which query parameters use. */
  readonly protoName: string;
  /** Number in the .proto file; 0 for `kind` and `apiVersion`, which are never sent. */
  readonly number: number;
  readonly type: TypeRef;
  /** Go's `omitempty`: the JSON has no empty text, number, list or map. */
  readonly omitEmpty: boolean;
  /** Go's `omitzero`: the JSON has no message without any value. */
  readonly omitZero: boolean;
  /** A message without this field is invalid. */
  readonly isRequired: boolean;
  /** Empty values are not sent (proto3). */
  readonly skipZero: boolean;
  /** Part of the message's `oneof`. */
  readonly isOneof: boolean;
}

/** One message type. */
export interface MessageType {
  /** Short unique name, such as `v1alpha1.Application`. */
  readonly id: string;
  /** Name of the Go type, for error messages. */
  readonly goType: string;
  /** Full name in the .proto files; empty for Kubernetes types, which do not register one. */
  readonly protoName: string;
  /** In the order of the Go struct, which is the order in JSON. */
  readonly fields: readonly FieldType[];
  /** True when `bytes` are base64 texts in decoded messages (API objects) and not `Uint8Array`. */
  readonly hasTextBytes: boolean;
}

/** One REST route of a method. */
export interface Route {
  readonly verb: string;
  /** Path template, such as `/api/v1/applications/{name}`. */
  readonly path: string;
  /** Field that the request body fills, `*` for the whole message, or empty when there is no body. */
  readonly body: string;
}

/** One gRPC method. */
export interface MethodType {
  /** Name in the .proto file. */
  readonly name: string;
  /** Name of the TypeScript method. */
  readonly tsName: string;
  /** Full gRPC path, such as `/version.VersionService/Version`. */
  readonly path: string;
  readonly request: MessageType;
  readonly response: MessageType;
  readonly isClientStream: boolean;
  readonly isServerStream: boolean;
  /** False when the request is `google.protobuf.Empty`. The TypeScript method then has no parameter for it. */
  readonly hasRequest: boolean;
  readonly routes: readonly Route[];
}

/** One gRPC service. */
export interface ServiceType {
  readonly name: ServiceName;
  /** The .proto file that defines it. */
  readonly file: string;
  readonly methods: readonly MethodType[];
}

/** Full name of a service, such as `application.ApplicationService`. */
export type ServiceName = keyof Services;

type RawField = [
  name: string,
  number: number,
  type: string,
  flags?: string,
  goType?: string,
  protoName?: string,
];
type RawMethod = [
  name: string,
  tsName: string,
  request: string,
  response: string,
  stream: string,
  ...routes: [verb: string, path: string, body?: string][],
];
interface SchemaFile {
  messages: Record<string, [goType: string, protoName: string, fields: RawField[]]>;
  services: Record<ServiceName, [file: string, methods: RawMethod[]]>;
}

/** Reads the schema and links its parts. Only used once; the maps are shared. */
class Schema {
  readonly #file: SchemaFile;
  readonly #messages = new Map<string, MessageType>();
  readonly services: ReadonlyMap<string, ServiceType>;
  readonly methods: ReadonlyMap<string, MethodType>;

  constructor() {
    const url = new URL('../../assets/rpc-schema.json', import.meta.url);
    this.#file = JSON.parse(readFileSync(url, 'utf8')) as SchemaFile;
    this.services = new Map(
      Object.entries(this.#file.services).map(([name, [file, methods]]) => {
        const service = name as ServiceName;
        return [name, { name: service, file, methods: methods.map((method) => this.#method(name, method)) }];
      }),
    );
    const methods = [...this.services.values()].flatMap((service) => service.methods);
    this.methods = new Map(methods.map((method) => [method.path, method]));
  }

  ids(): string[] {
    return Object.keys(this.#file.messages);
  }

  message(id: string): MessageType {
    const known = this.#messages.get(id);
    if (known !== undefined) return known;
    const raw = Object.hasOwn(this.#file.messages, id) ? this.#file.messages[id] : undefined;
    if (raw === undefined) throw new ArgoError('INTERNAL', `unknown message type ${id}`);
    const [goType, protoName, rawFields] = raw;
    const fields: FieldType[] = [];
    const message: MessageType = {
      id,
      goType,
      protoName,
      fields,
      hasTextBytes: /^(v1alpha1|core|meta)\./.test(id),
    };
    // Registered before its fields are read, so that a message may contain itself.
    this.#messages.set(id, message);
    for (const field of rawFields) fields.push(this.#field(field));
    return message;
  }

  #field([name, number, type, flags = '', goType = '', protoName = '']: RawField): FieldType {
    return {
      name,
      protoName: protoName || name,
      number,
      type: this.#type(type, goType),
      omitEmpty: flags.includes('o'),
      omitZero: flags.includes('z'),
      isRequired: flags.includes('r'),
      skipZero: flags.includes('3'),
      isOneof: flags.includes('1'),
    };
  }

  #type(text: string, goType = ''): TypeRef {
    if (text.startsWith('*')) return { ...this.#type(text.slice(1), goType), isPointer: true };
    const base = { isPointer: false, message: undefined, item: undefined };
    const prefix = text.slice(0, 2);
    if (prefix === '[]' || prefix === '{}') {
      const item = this.#type(text.slice(2));
      const implied = `${prefix === '[]' ? '[]' : 'map[string]'}${item.isPointer ? '*' : ''}${item.goType}`;
      return { ...base, kind: prefix === '[]' ? 'list' : 'map', goType: goType || implied, item };
    }
    const at = text.indexOf('@');
    if (at !== -1) {
      const message = this.message(text.slice(at + 1));
      return { ...base, kind: (text.slice(0, at) || 'message') as Kind, goType: message.goType, message };
    }
    return {
      ...base,
      kind: text as Kind,
      goType: goType || (GO_TYPES[text] ?? text),
      message: HIDDEN_MESSAGES.get(text),
    };
  }

  #method(service: string, [name, tsName, requestId, response, stream, ...routes]: RawMethod): MethodType {
    const request = this.message(requestId);
    return {
      name,
      tsName,
      path: `/${service}/${name}`,
      request,
      response: this.message(response),
      isClientStream: stream.includes('c'),
      isServerStream: stream.includes('s'),
      hasRequest: requestId !== EMPTY,
      routes: routes.map(([verb, path, body = '']) => ({ verb, path, body })),
    };
  }
}

const EMPTY = 'emptypb.Empty';

/** Go types that differ from the name of the kind. */
const GO_TYPES: Readonly<Record<string, string>> = {
  bytes: '[]uint8',
  time: 'v1.Time',
  microtime: 'v1.MicroTime',
  intstr: 'intstr.IntOrString',
};

/** A message that nobody sees, because its JSON is a single value. */
function hiddenMessage(goType: string, ...fields: [name: string, kind: Kind][]): MessageType {
  const base = { omitEmpty: false, omitZero: false, isRequired: false, skipZero: false, isOneof: false };
  return {
    id: goType,
    goType,
    protoName: '',
    hasTextBytes: false,
    fields: fields.map(([name, kind], i) => {
      const type = { kind, isPointer: false, goType: kind, message: undefined, item: undefined };
      return { ...base, name, protoName: name, number: i + 1, type };
    }),
  };
}

const TIMESTAMP = hiddenMessage('v1.Timestamp', ['seconds', 'int64'], ['nanos', 'int32']);

const HIDDEN_MESSAGES: ReadonlyMap<string, MessageType> = new Map([
  ['time', TIMESTAMP],
  ['microtime', TIMESTAMP],
  [
    'intstr',
    hiddenMessage('intstr.IntOrString', ['type', 'int64'], ['intVal', 'int32'], ['strVal', 'string']),
  ],
  // The field has the type `bytes`, but holds JSON text.
  ['raw', hiddenMessage('runtime.RawExtension', ['raw', 'string'])],
]);

let loaded: Schema | undefined;
const schema = (): Schema => (loaded ??= new Schema());

/** Looks up a message type by its short name, such as `v1alpha1.Application`. */
export const messageType = (id: string): MessageType => schema().message(id);

/** The short names of all message types. */
export const messageIds = (): string[] => schema().ids();

/** Looks up a service by its full name. */
export function serviceType(name: ServiceName): ServiceType {
  const service = schema().services.get(name);
  if (service === undefined) throw new ArgoError('INTERNAL', `unknown gRPC service ${name}`);
  return service;
}

/** Looks up a method by its full gRPC path. `undefined` for methods outside the schema, such as health checks. */
export const methodType = (path: string): MethodType | undefined => schema().methods.get(path);

/** All services in the order in which the API server registers them; REST routes match in this order. */
export const serviceTypes = (): ServiceType[] => [...schema().services.values()];
