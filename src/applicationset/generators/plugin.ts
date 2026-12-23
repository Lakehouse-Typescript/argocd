/** Parameters from an HTTP service of the user. */
import type { PluginGenerator } from '../../api/types.ts';
import { ArgoError, withContext, wrapError } from '../../errors.ts';
import { numberError, parseInt64 } from '../../gotemplate/strconv.ts';
import { isObject, type JsonObject, own, stringifyJson } from '../../json/index.ts';
import { SECRET } from '../../settings/manager.ts';
import { configMapData, type Data, secretData } from '../../settings/objects.ts';
import { replaceSecretReference } from '../../settings/secret-references.ts';
import { flattenParams, type Params, pluginInput } from '../params.ts';
import { answerJson, isEmptyAnswer, requestText, type ScmAnswer } from '../scm/http.ts';
import { decodeObject, decodeObjects, mismatch } from './decode.ts';
import { addValues, type GeneratorContext, type GeneratorType, SLOW_REQUEUE_MS } from './types.ts';

const DEFAULT_TIMEOUT_SECONDS = 30;

/** The plugin generator. */
export const pluginGenerator: GeneratorType<PluginGenerator> = {
  async generate(spec, context) {
    const parameters = spec.input?.parameters ?? {};
    const endpoint = await withContext(
      'error getting plugin from generator',
      readEndpoint(spec.configMapRef.name, context),
    );
    const found = await withContext('error listing params', requestParams(endpoint, parameters, context));
    const isGoTemplate = context.appSet.spec.goTemplate === true;
    return found.map((object) => {
      const params = isGoTemplate ? object : flattenParams(object);
      params['generator'] = pluginInput(parameters);
      try {
        return addValues(params, spec.values, context);
      } catch (error) {
        throw wrapError('error generating params', error);
      }
    });
  },
  requeueAfterMs: () => SLOW_REQUEUE_MS,
};

interface Endpoint {
  readonly baseUrl: string;
  readonly token: string;
  readonly timeoutMs: number;
}

/** Reads the address and the token of a plugin from its ConfigMap in the namespace of Argo CD. */
async function readEndpoint(name: string, context: GeneratorContext): Promise<Endpoint> {
  const { reader, namespace, signal } = context;
  const configMap = reader.get('ConfigMap', namespace, name, signal);
  const config = configMapData(await withContext('error fetching ConfigMap', configMap));
  for (const key of ['baseUrl', 'token'])
    if (!config.get(key))
      throw new ArgoError('CONFIG_INVALID', `error fetching ConfigMap: ${key} not found in ConfigMap`);
  const reference = config.get('token') ?? '';
  const token = await withContext('error fetching Secret token', readToken(reference, context));
  return { baseUrl: config.get('baseUrl') ?? '', token, timeoutMs: timeoutOf(config) * 1000 };
}

function timeoutOf(config: Data): number {
  const text = config.get('requestTimeout');
  if (text === undefined) return DEFAULT_TIMEOUT_SECONDS;
  const { value, error } = parseInt64(text, 10);
  if (error !== undefined)
    throw new ArgoError('CONFIG_INVALID', `error set requestTimeout : ${numberError('Atoi', text, error)}`);
  return value > 0n ? Math.min(Number(value), 86_400) : DEFAULT_TIMEOUT_SECONDS;
}

/** The token that `$key` in `argocd-secret` or `$secret:key` in another secret has. */
async function readToken(
  reference: string,
  { reader, namespace, signal, logger }: GeneratorContext,
): Promise<string> {
  if (!reference.startsWith('$'))
    throw new ArgoError(
      'CONFIG_INVALID',
      "token is empty, or does not reference a secret key starting with '$'",
    );
  const [first = '', key] = reference.split(':');
  const name = key === undefined ? SECRET : first.slice(1);
  const secret = await withContext(
    `error fetching secret ${namespace}/${name}`,
    reader.get('Secret', namespace, name, signal),
  );
  return replaceSecretReference(key === undefined ? first : `$${key}`, secretData(secret), logger);
}

async function requestParams(
  { baseUrl, token, timeoutMs }: Endpoint,
  parameters: JsonObject,
  { appSet, signal }: GeneratorContext,
): Promise<Params[]> {
  const applicationSetName = appSet.metadata.name ?? '';
  const hasParameters = Object.keys(parameters).length > 0;
  const answer = requestText({
    url: `${baseUrl}${baseUrl.endsWith('/') ? '' : '/'}api/v1/getparams.execute`,
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: `${stringifyJson({ applicationSetName, input: hasParameters ? { parameters } : {} })}\n`,
    timeoutMs,
    signal,
  });
  return withContext(`error get api '${applicationSetName}'`, answer.then(readAnswer));
}

/** How much of a wrong answer goes into the error message, and with it into the status of the ApplicationSet. */
const MAX_SHOWN = 1024;

function readAnswer(answer: ScmAnswer): Params[] {
  const { status, text } = answer;
  const shown = text.slice(0, MAX_SHOWN);
  if (status < 200 || status > 299)
    throw new ArgoError('UNAVAILABLE', `API error with status code ${status}: ${reasonOf(answer) ?? shown}`);
  try {
    return isEmptyAnswer(answer) ? [] : readParameters(answerJson(answer, { isStream: true }));
  } catch (error) {
    const { message, code } = wrapError('', error);
    throw new ArgoError(code, `${message.slice(2)}: ${shown}`, { cause: error });
  }
}

/** The message of an error that is a JSON object. */
function reasonOf(answer: ScmAnswer): string | undefined {
  try {
    const { message, error } = decodeObject(answerJson(answer));
    return [message, error].find((value) => typeof value === 'string') ?? '';
  } catch {
    return undefined;
  }
}

function readParameters(answer: unknown): Params[] {
  if (answer === null) return [];
  if (!isObject(answer)) throw mismatch(answer, 'plugin.ServiceResponse');
  const output = own(answer, 'output') ?? {};
  if (!isObject(output)) throw mismatch(output, 'plugin.Output', 'Go struct field ServiceResponse.output');
  return decodeObjects(own(output, 'parameters'), 'ServiceResponse.output.parameters');
}
