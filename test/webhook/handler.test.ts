/** Sends webhook requests to our handler and compares what happens with the original. */
import assert from 'node:assert/strict';
import { createServer, type Server, request as sendRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import type { Application } from '../../src/api/types.ts';
import { ArgoError } from '../../src/errors.ts';
import type { MetricsRegistry } from '../../src/metrics/registry.ts';
import type { HttpHandler } from '../../src/rpc/http.ts';
import { originalAnswers } from '../support/conformance.ts';
import { cases, type WebhookCase } from './cases.ts';
import { signed, type TestRequest, withBody } from './payloads.ts';
import { start } from './world.ts';

const ORACLE = '/opt/oracle/bin/oracle-application-server';
const REQUESTS = 'argocd_webhook_requests_total';

interface Outcome {
  status: number;
  body: string;
  patches: string[];
  metrics: Record<string, number>;
  requests: string[];
}

let handler: HttpHandler = () => undefined;
let internet: WebhookCase['http'] = {};
let asked: string[] = [];

const listen = async (listener: HttpHandler): Promise<{ server: Server; url: string }> => {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};

/** Stands for api.bitbucket.org and for a Bitbucket Server. */
const other = await listen((request, response) => {
  const url = new URL(request.url ?? '/', 'http://x');
  const path = url.pathname
    .replace(/^\/cloud/, 'https://api.bitbucket.org/2.0')
    .replace(/^\/server/, 'https://bitbucket.example.com');
  asked.push(`${request.headers.authorization ?? ''} ${path}`);
  const answer = internet[`${path}#${url.searchParams.get('start')}`] ?? internet[path];
  response.writeHead(answer?.status ?? 404, { 'content-type': 'application/json' });
  response.end(JSON.stringify(answer?.body ?? {}));
});
const own = await listen((request, response) => handler(request, response));
after(() => {
  for (const { server } of [other, own]) {
    server.closeAllConnections();
    server.close();
  }
});

const SERVER = /https:\/\/bitbucket\.example\.com/g;
const toLocal = (text: string): string => text.replace(SERVER, `${other.url}/server`);
const fromLocal = (text: string): string =>
  text.replaceAll(`${other.url}/server`, 'https://bitbucket.example.com');

function ask({ method, url, headers, body }: TestRequest): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const encoded = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name, Buffer.from(value).toString('latin1')]),
    );
    const options = { method, headers: { ...encoded, 'content-length': Buffer.byteLength(body, 'base64') } };
    const request = sendRequest(own.url + url, { ...options, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
      );
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(Buffer.from(body, 'base64'));
  });
}

/** The counters with their labels, as the oracle names them. */
function countersOf(metrics: MetricsRegistry): Record<string, number> {
  const counters: [string, number][] = [];
  for (const line of metrics.render().split('\n')) {
    const [, name = '', labels = '', value] = /^(argocd_webhook_\w+_total)\{(.*)\} (\d+)$/.exec(line) ?? [];
    const texts = [...labels.matchAll(/="([^"]*)"/g)].map(([, text]) => fromLocal(text ?? ''));
    if (value === undefined || texts[0] === '') continue;
    counters.push([[name, ...texts].join(' '), Number(value)]);
  }
  return Object.fromEntries(counters);
}

async function ours(original: WebhookCase): Promise<Outcome> {
  const { http, request, ...rest } = original;
  const world: WebhookCase = { ...(JSON.parse(toLocal(JSON.stringify(rest))) as typeof rest), http, request };
  internet = http;
  asked = [];
  const {
    handler: webhookHandler,
    patches,
    metrics,
  } = await start(world, { bitbucketCloudApi: `${other.url}/cloud` });
  handler = webhookHandler.handle;
  // The signature in the case is for the original body.
  const isServer = Buffer.from(request.body, 'base64').toString().includes('https://bitbucket.example.com');
  const answer = await ask(isServer ? localRequest(request, world) : request);
  await webhookHandler.close();
  return { ...answer, patches: patches.sort(), metrics: countersOf(metrics), requests: normalized(asked) };
}

function localRequest(request: TestRequest, { secrets }: WebhookCase): TestRequest {
  const body = toLocal(Buffer.from(request.body, 'base64').toString());
  return signed(withBody(request, body), 'X-Hub-Signature', secrets.bitbucketServer ?? '', 'sha256=');
}

/** Without queries, since they need not have the same parameters. */
const normalized = (requests: readonly string[]): string[] =>
  [...new Set(requests.map((line) => line.replace(/\?.*$/, '')))].sort();

describe('webhooks do the same as with the original', () => {
  let answers: Outcome[] = [];
  before(() => {
    const calls = cases.map(({ name: _, ...p }) => ({ op: 'webhook', p }));
    answers = originalAnswers('webhook/handler', calls, ORACLE).map(({ result, error }) => {
      assert.equal(error, undefined);
      const outcome = result as Outcome & { patches: string[] | null; requests: string[] | null };
      // The original also counts events that name no repository.
      const { [`${REQUESTS} `]: _, ...metrics } = outcome.metrics;
      const { patches, requests } = outcome;
      return { ...outcome, metrics, patches: patches ?? [], requests: normalized(requests ?? []) };
    });
  });
  for (const [index, original] of cases.entries())
    test(original.name, async () => {
      assert.deepEqual(await ours(original), answers[index]);
    });
});

test('a conflict leads to another attempt', async () => {
  const [world] = cases;
  let attempts = 0;
  const client = {
    async patch(): Promise<Application> {
      attempts++;
      if (attempts < 3) throw new ArgoError('CONFLICT', 'changed');
      return world!.applications[0]!;
    },
  };
  const { handler: webhookHandler } = await start(world!, { client });
  handler = webhookHandler.handle;
  assert.equal((await ask(world!.request)).status, 200);
  await webhookHandler.close();
  assert.equal(attempts, 3);
});
