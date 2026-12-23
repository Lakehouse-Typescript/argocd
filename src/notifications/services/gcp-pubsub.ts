/** Messages for a topic of Google Cloud Pub/Sub. The recipient is the topic, by default the one of the settings. */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ArgoError } from '../../errors.ts';
import { TokenSource } from '../../git/tokens.ts';
import { decodeJson, integer, struct, text } from '../../settings/go-decode.ts';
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
  const credentials = new GoogleCredentials(context, keyFile);
  return {
    async send({ message = '', gcppubsub }, { recipient }, signal) {
      if (project === '') throw new ArgoError('CONFIG_INVALID', 'pubsub: projectID string is empty');
      const names = [project, recipient || defaultTopic].map(encodeURIComponent);
      if (names.some((name) => /^\.{0,2}$/.test(name))) {
        throw new ArgoError('INVALID_ARGUMENT', 'pubsub: the name of the topic is not valid');
      }
      const headers: Header[] = [JSON_CONTENT];
      if (!emulator) headers.push(bearer(await credentials.token(signal)));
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

const tokenAnswer = struct('Token', { access_token: text, expires_in: integer });

/** Finds the identity of the service: a key file, the default credentials of gcloud or the ones of the pod. */
class GoogleCredentials {
  readonly #context: ServiceContext;
  readonly #keyFile: string | undefined;
  readonly #tokens: TokenSource;
  #podToken: { value: string; expiresAt: number } | undefined;

  constructor(context: ServiceContext, keyFile: string | undefined) {
    this.#context = context;
    this.#keyFile = keyFile;
    this.#tokens = new TokenSource({ env: context.http.env, logger: context.logger });
  }

  async token(signal: AbortSignal): Promise<string> {
    const file = this.#keyFile || this.#context.http.env['GOOGLE_APPLICATION_CREDENTIALS'];
    if (file) return this.#tokens.googleCloud(await readFile(file, 'utf8'), signal);
    const known = join(homedir(), '.config/gcloud/application_default_credentials.json');
    const text = await readFile(known, 'utf8').catch(() => undefined);
    return text === undefined ? this.#tokenOfPod(signal) : this.#tokens.googleCloud(text, signal);
  }

  async #tokenOfPod(signal: AbortSignal): Promise<string> {
    const { http, now } = this.#context;
    if (this.#podToken && this.#podToken.expiresAt > now()) return this.#podToken.value;
    const serviceUrl = `http://${http.env['GCE_METADATA_HOST'] || 'metadata.google.internal'}`;
    const url = `${serviceUrl}/computeMetadata/v1/instance/service-accounts/default/token`;
    const response = await httpClient(this.#context, {}, serviceUrl, 5000).send(
      { method: 'GET', url, headers: [['Metadata-Flavor', 'Google']] },
      signal,
    );
    const { access_token, expires_in = 0 } = decodeJson(response.body, tokenAnswer) ?? {};
    if (response.status !== 200 || !access_token) {
      throw new ArgoError('UNAUTHENTICATED', 'google: could not find default credentials');
    }
    this.#podToken = { value: access_token, expiresAt: now() + (Number(expires_in) - 60) * 1000 };
    return access_token;
  }
}
