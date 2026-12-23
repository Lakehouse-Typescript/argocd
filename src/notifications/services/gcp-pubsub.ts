/** Messages for a topic of Google Cloud Pub/Sub. The recipient is the topic, by default the one of the settings. */
import { GoogleCredentials, type MetadataAnswer } from '../../cloud/google.ts';
import { ArgoError } from '../../errors.ts';
import type { HttpRequest } from '../../git/http.ts';
import { decodeJson, struct, text } from '../../settings/go-decode.ts';
import { goMap, goString, goStruct, optional, orderedJson } from '../go-types.ts';
import { bearer, type Header, type HttpResponse, JSON_CONTENT } from '../http.ts';
import type { Notification } from './notification.ts';
import { sendWithRetries } from './retry.ts';
import {
  httpClient,
  type ParseTemplate,
  type ServiceContext,
  serviceFactory,
  type Templater,
} from './service.ts';

/** Attributes of a message. */
export const gcpPubsubNotification = goStruct('services.GcpPubsubNotification', {
  attributes: optional(goMap(goString)),
});

/** Renders the attributes. Like in the original, a mistake in a template shows only when it is used. */
export function gcpPubsubTemplater(
  name: string,
  { attributes }: NonNullable<Notification['gcppubsub']>,
  parse: ParseTemplate,
): Templater {
  return (notification, vars) => {
    notification.gcppubsub = { ...notification.gcppubsub };
    if (!attributes?.size) return;
    notification.gcppubsub.attributes = new Map(
      [...attributes].map(([key, source]) => [key, parse(name, source)(vars) || source]),
    );
  };
}

const options = struct('services.GcpPubsubOptions', { topic: text, project: text, keyFile: text });

const RETRIES = { max: 5, minWaitMs: 100, maxWaitMs: 10_000 };
const DEFAULT_HOST = 'pubsub.googleapis.com';

/** Publishes the message with the REST API. The original uses gRPC. */
export const gcpPubsub = serviceFactory(options, (settings, context) => {
  const { env } = context.http;
  const { topic: defaultTopic = '', project = '', keyFile } = settings;
  const emulator = env['PUBSUB_EMULATOR_HOST'];
  const serviceUrl = emulator ? `http://${emulator}` : `https://${DEFAULT_HOST}`;
  const sendToMetadata = (request: HttpRequest): Promise<MetadataAnswer> => askMetadata(request, context);
  const credentials = new GoogleCredentials({ env, keyFile, sendToMetadata });
  return {
    async send({ message = '', gcppubsub }, { recipient }, signal) {
      if (project === '') throw new ArgoError('CONFIG_INVALID', 'pubsub: projectID string is empty');
      const names = [project, recipient || defaultTopic].map(encodeURIComponent);
      if (names.some((name) => /^\.{0,2}$/.test(name))) {
        throw new ArgoError('INVALID_ARGUMENT', 'pubsub: the name of the topic is not valid');
      }
      const headers: Header[] = [JSON_CONTENT];
      if (!emulator) headers.push(bearer((await credentials.token(signal)).token));
      const data = Buffer.from(message).toString('base64') || undefined;
      const attributes = gcppubsub?.attributes?.size ? Object.fromEntries(gcppubsub.attributes) : undefined;
      const { response, error } = await sendWithRetries(
        httpClient(context, {}, serviceUrl),
        {
          method: 'POST',
          url: `${serviceUrl}/v1/projects/${names[0]}/topics/${names[1]}:publish`,
          headers,
          body: orderedJson({ messages: [{ data, attributes }] }),
        },
        RETRIES,
        signal,
      );
      if (!response) throw error ?? new ArgoError('UNAVAILABLE', 'no answer');
      if (response.status !== 200) throw requestError(response);
    },
  };
});

const errorAnswer = struct('Answer', { error: struct('Error', { message: text, status: text }) });

/** The error in the notation of gRPC, like in the original. */
function requestError({ status, body }: HttpResponse): ArgoError {
  let details: { message?: string; status?: string } = {};
  try {
    details = decodeJson(body, errorAnswer)?.error ?? {};
  } catch {
    // The status has to be enough.
  }
  const code = (details.status ?? 'UNKNOWN')
    .toLowerCase()
    .replace(/(?:^|_)([a-z])/g, (_, letter: string) => letter.toUpperCase());
  const description = details.message || `unexpected HTTP status code received from server: ${status}`;
  return new ArgoError('UNAVAILABLE', `rpc error: code = ${code} desc = ${description}`);
}

/** Sends a request to the metadata server like all others of this service. */
async function askMetadata(request: HttpRequest, context: ServiceContext): Promise<MetadataAnswer> {
  const { url, headers = {}, timeoutMs = 0, signal = new AbortController().signal } = request;
  const answer = await httpClient(context, {}, url, timeoutMs).send(
    { method: 'GET', url, headers: Object.entries(headers) },
    signal,
  );
  return { status: answer.status, statusText: answer.statusText, text: answer.body };
}
