/** Calls of AWS services, with the identity that the environment of the controller offers. */
import { type AwsConfig, loadAwsConfig } from '../../cloud/aws.ts';
import type { AwsService as CloudService } from '../../cloud/aws-endpoint.ts';
import { postToAws } from '../../cloud/aws-request.ts';
import { withContext } from '../../errors.ts';
import type { Environment } from '../../git/env.ts';
import { stringifyJson } from '../../json/index.ts';
import { answerJson, isEmptyAnswer, requestText } from './http.ts';

/** A service of AWS that is called with JSON. */
export interface AwsService extends CloudService {
  /** Put before the operation in the header `X-Amz-Target`. */
  readonly target: string;
}

/** Options of {@link AwsClient}. */
export interface AwsClientOptions {
  /** By default the region of the environment or of the profile. */
  readonly region?: string | undefined;
  /** A role to assume with the credentials of the environment. */
  readonly role?: string | undefined;
  readonly env: Environment;
  readonly signal: AbortSignal | undefined;
}

/** Calls operations of AWS services in one region. */
export class AwsClient {
  readonly #options: AwsClientOptions;
  #config: Promise<AwsConfig> | undefined;

  constructor(options: AwsClientOptions) {
    this.#options = options;
  }

  /** Calls an operation. The code of the error is NOT_FOUND when AWS names one of the types in `notFound`. */
  async call(
    service: AwsService,
    operation: string,
    input: object,
    notFound: readonly string[] = [],
  ): Promise<unknown> {
    this.#config ??= this.#load();
    const call = this.#config.then(async (config) =>
      postToAws({
        service,
        credentials: await config.credentials(),
        region: config.region,
        url: config.endpoint(service),
        headers: {
          'content-type': 'application/x-amz-json-1.1',
          'x-amz-target': `${service.target}.${operation}`,
        },
        body: stringifyJson(input),
        notFound,
        send: requestText,
        signal: this.#options.signal,
      }),
    );
    const answer = await withContext(`operation error ${service.label}: ${operation}`, call);
    return isEmptyAnswer(answer) ? undefined : answerJson(answer);
  }

  async #load(): Promise<AwsConfig> {
    const { role, ...options } = this.#options;
    const config = await loadAwsConfig(options);
    return role ? config.withRole(role) : config;
  }
}
