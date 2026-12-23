/** The gRPC protocol between the repo server and the servers of config management plugins. */
import { status } from '@grpc/grpc-js';
import protobuf from 'protobufjs';
import { ArgoError, type ArgoErrorCode } from '../errors.ts';
import { type Environment, numberFromEnv } from '../git/env.ts';
import type { ParameterAnnouncement } from './types.ts';

/** Where the plugins of an installation have their sockets, from `ARGOCD_PLUGINSOCKFILEPATH`. */
export const pluginSocketsFromEnv = (env: Environment = process.env): string =>
  env['ARGOCD_PLUGINSOCKFILEPATH'] || '/home/argocd/cmp-server/plugins';

/** Size limit for messages in both directions, from `ARGOCD_GRPC_MAX_SIZE_MB`. */
export const messageLimits = (env: Environment = process.env) => {
  const bytes = numberFromEnv(env, 'ARGOCD_GRPC_MAX_SIZE_MB', 100, 0, 2 ** 31 - 1) * 1024 * 1024;
  return { 'grpc.max_receive_message_length': bytes, 'grpc.max_send_message_length': bytes };
};

/** Tells what follows in a stream of files. */
export interface PluginFileMetadata {
  appName: string;
  /** Path of the application in the archive. */
  appRelPath: string;
  /** SHA-256 of the archive in hexadecimal. */
  checksum: string;
  size: number;
  /** Variables for the commands of the plugin. */
  env: { name: string; value: string }[];
}

/** One message of a stream of files: first the metadata, then the pieces of the archive. */
export interface PluginRequest {
  metadata?: PluginFileMetadata;
  file?: { chunk: Uint8Array };
}

/** What a plugin tells about its configuration. */
export interface PluginConfiguration {
  /** The plugin can tell which sources it supports. */
  isDiscoveryConfigured: boolean;
  /** The plugin gets the credentials of the repository. */
  provideGitCreds: boolean;
}

/** Whether a plugin supports a source. */
export interface PluginMatch {
  isSupported: boolean;
  isDiscoveryEnabled: boolean;
}

/** Field numbers are those of the original's `cmpserver/plugin/plugin.proto`. */
const { root } = protobuf.parse(`
  syntax = "proto3";
  package plugin;
  message AppStreamRequest {
    oneof request {
      ManifestRequestMetadata metadata = 1;
      File file = 2;
    }
  }
  message ManifestRequestMetadata {
    string appName = 1;
    string appRelPath = 2;
    string checksum = 3;
    int64 size = 4;
    repeated EnvEntry env = 5;
  }
  message EnvEntry {
    string name = 1;
    string value = 2;
  }
  message File {
    bytes chunk = 1;
  }
  message ManifestResponse {
    repeated string manifests = 1;
    string sourceType = 2;
  }
  message RepositoryResponse {
    bool isSupported = 1;
    bool isDiscoveryEnabled = 2;
  }
  message ParametersAnnouncementResponse {
    repeated ParameterAnnouncement parameterAnnouncements = 1;
  }
  message ParameterAnnouncement {
    string name = 1;
    string title = 2;
    string tooltip = 3;
    bool required = 4;
    string itemType = 5;
    string collectionType = 6;
    string string = 7;
    repeated string array = 8;
    map<string, string> map = 9;
  }
  message CheckPluginConfigurationResponse {
    bool isDiscoveryConfigured = 1;
    bool provideGitCreds = 2;
  }
  message Empty {}
`);

/** Reads and writes messages of one type. */
export interface Codec<T> {
  encode(value: T): Buffer;
  decode(data: Buffer): T;
}

/** @param keepsDefaults Whether fields with default values, which are not sent, are set in decoded messages. */
function codec<T extends object>(name: string, keepsDefaults = true): Codec<T> {
  const type = root.lookupType(`plugin.${name}`);
  const options = { defaults: keepsDefaults, arrays: keepsDefaults, longs: Number };
  return {
    encode: (value) => Buffer.from(type.encode(type.create(value)).finish()),
    decode: (data) => type.toObject(type.decode(data), options) as T,
  };
}

/** One operation of a plugin server. */
export interface PluginMethod<Request, Response> {
  path: string;
  requestStream: boolean;
  request: Codec<Request>;
  response: Codec<Response>;
}

const method = <Request, Response>(
  name: string,
  requestStream: boolean,
  request: Codec<Request>,
  response: Codec<Response>,
): PluginMethod<Request, Response> => ({
  path: `/plugin.ConfigManagementPluginService/${name}`,
  requestStream,
  request,
  response,
});

const files = codec<PluginRequest>('AppStreamRequest');

/** Asks for the configuration, without sending files. */
export const checkConfiguration = method(
  'CheckPluginConfiguration',
  false,
  codec<object>('Empty'),
  codec<PluginConfiguration>('CheckPluginConfigurationResponse'),
);
/** Asks whether the plugin supports the files. */
export const matchRepository = method(
  'MatchRepository',
  true,
  files,
  codec<PluginMatch>('RepositoryResponse'),
);
/** Generates manifests from the files. */
export const generateManifest = method(
  'GenerateManifest',
  true,
  files,
  codec<{ manifests: string[] }>('ManifestResponse'),
);
/** Asks which parameters the plugin accepts for the files. */
export const getParameters = method(
  'GetParametersAnnouncement',
  true,
  files,
  codec<{ parameterAnnouncements?: ParameterAnnouncement[] }>('ParametersAnnouncementResponse', false),
);

/** Tells what is wrong with a parameter announcement that a user wrote. */
export const announcementProblem = (value: object): string | null =>
  root.lookupType('plugin.ParameterAnnouncement').verify(value);

const CODES: Partial<Record<status, [name: string, code: ArgoErrorCode]>> = {
  [status.CANCELLED]: ['Canceled', 'ABORTED'],
  [status.INVALID_ARGUMENT]: ['InvalidArgument', 'INVALID_ARGUMENT'],
  [status.DEADLINE_EXCEEDED]: ['DeadlineExceeded', 'TIMEOUT'],
  [status.NOT_FOUND]: ['NotFound', 'NOT_FOUND'],
  [status.ALREADY_EXISTS]: ['AlreadyExists', 'ALREADY_EXISTS'],
  [status.PERMISSION_DENIED]: ['PermissionDenied', 'PERMISSION_DENIED'],
  [status.RESOURCE_EXHAUSTED]: ['ResourceExhausted', 'UNAVAILABLE'],
  [status.FAILED_PRECONDITION]: ['FailedPrecondition', 'FAILED_PRECONDITION'],
  [status.ABORTED]: ['Aborted', 'ABORTED'],
  [status.OUT_OF_RANGE]: ['OutOfRange', 'INVALID_ARGUMENT'],
  [status.UNIMPLEMENTED]: ['Unimplemented', 'UNIMPLEMENTED'],
  [status.INTERNAL]: ['Internal', 'INTERNAL'],
  [status.UNAVAILABLE]: ['Unavailable', 'UNAVAILABLE'],
  [status.DATA_LOSS]: ['DataLoss', 'INTERNAL'],
  [status.UNAUTHENTICATED]: ['Unauthenticated', 'UNAUTHENTICATED'],
};

/** The error for a failed call, with the text that Go gives it. */
export function callError(code: status, details: string): ArgoError {
  const [name, ourCode] = CODES[code] ?? ['Unknown', 'MANIFEST_GENERATION_FAILED'];
  return new ArgoError(ourCode, `rpc error: code = ${name} desc = ${details}`);
}
