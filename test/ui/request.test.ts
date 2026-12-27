import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { stringifyJson } from '../../src/json/index.ts';
import { readEvents } from '../../src/ui/lib/event-stream.ts';
import { follow, loadAndFollow, type PageState, wait } from '../../src/ui/lib/follow.ts';
import { ApiClient, isAborted, path, queryString, RequestError } from '../../src/ui/lib/request.ts';

const streamOf = (...parts: (string | Uint8Array)[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const part of parts)
        controller.enqueue(typeof part === 'string' ? new TextEncoder().encode(part) : part);
      controller.close();
    },
  });
const collect = async <T>(items: AsyncIterable<T>): Promise<T[]> => {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
};

describe('paths and queries', () => {
  it('escapes names', () => {
    assert.equal(
      path`/v1/clusters/${'https://a.example.com?x'}/y`,
      '/v1/clusters/https%3A%2F%2Fa.example.com%3Fx/y',
    );
    assert.equal(path`/v1/applications/${'a/../b'}`, '/v1/applications/a%2F..%2Fb');
  });
  it('refuses names that browsers resolve', () => {
    for (const name of ['.', '..']) assert.throws(() => path`/v1/applications/${name}`, RequestError);
  });
  it('repeats lists and leaves out what is not set', () => {
    assert.equal(
      queryString({ a: ['x', 'y'], b: undefined, c: false, d: 'ä&' }),
      '?a=x&a=y&c=false&d=%C3%A4%26',
    );
    assert.equal(queryString({}), '');
  });
});

describe('readEvents', () => {
  it('puts the pieces of events together', async () => {
    const body = streamOf(
      'data: {"a"',
      ':1}\n\nda',
      'ta: two\r\n\r\n: comment\n\n',
      'data: x\ndata: y\n\ndata: lost',
    );
    assert.deepEqual(await collect(readEvents(body)), ['{"a":1}', 'two', 'x\ny']);
  });
  it('does not break letters of several bytes', async () => {
    const bytes = new TextEncoder().encode('data: grüße 🚀\n\n');
    const body = streamOf(...Array.from(bytes, (_, index) => bytes.slice(index, index + 1)));
    assert.deepEqual(await collect(readEvents(body)), ['grüße 🚀']);
  });
  it('dispatches CR events and empty data fields across split CRLF boundaries', async () => {
    const body = streamOf('data: a\r', '', '\ndata\rdata: b\r\r', '\ndata\r\n\r\n');
    assert.deepEqual(await collect(readEvents(body)), ['a\n\nb', '']);
    assert.equal(body.locked, false);
  });
  it('closes the connection when the reader stops', async () => {
    let isClosed = false;
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new TextEncoder().encode('data: x\n\n')),
      cancel: () => {
        isClosed = true;
      },
    });
    for await (const _ of readEvents(body)) break;
    assert.ok(isClosed);
    assert.equal(body.locked, false);
  });
});

/** A client whose server is a function. */
const clientOf = (
  answer: (request: Request) => Response | Promise<Response>,
  onUnauthenticated = () => undefined,
) =>
  new ApiClient({
    base: '/argo/',
    onUnauthenticated,
    fetch: async (input, init) => answer(new Request(`https://cd.example.com${String(input)}`, init)),
  });

describe('ApiClient', () => {
  it('sends JSON below the base', async () => {
    const client = clientOf(async (request) =>
      Response.json({
        url: request.url,
        method: request.method,
        type: request.headers.get('content-type'),
        body: await request.text(),
      }),
    );
    assert.deepEqual(await client.post('/v1/applications', { a: 1 }, { query: { upsert: true } }), {
      url: 'https://cd.example.com/argo/api/v1/applications?upsert=true',
      method: 'POST',
      type: 'application/json',
      body: '{"a":1}',
    });
    // The server refuses changes without this type, since other sites cannot send it.
    assert.equal((await client.delete<{ type: string }>('/v1/x')).type, 'application/json');
  });

  it('sends large numbers back as they came', async () => {
    const text = '{"id":12345678901234567890}';
    const client = clientOf(
      async (request) => new Response(request.method === 'GET' ? text : await request.text()),
    );
    const object = await client.get('/v1/x');
    assert.equal(stringifyJson(await client.put('/v1/x', object)), text);
  });

  const failures: [name: string, response: () => Response, code: string, message: RegExp][] = [
    [
      'an error of the API',
      () =>
        Response.json(
          { error: 'permission denied', code: 7, message: 'permission denied: sync' },
          { status: 403 },
        ),
      'PERMISSION_DENIED',
      /permission denied: sync/,
    ],
    [
      'a proxy without a server',
      () => new Response('<html>Bad Gateway', { status: 502 }),
      'UNAVAILABLE',
      /./,
    ],
    [
      'a missing object',
      () => Response.json({ code: 5, message: 'not found' }, { status: 404 }),
      'NOT_FOUND',
      /not found/,
    ],
  ];
  for (const [name, response, code, message] of failures)
    it(`explains ${name}`, async () => {
      await assert.rejects(clientOf(response).get('/v1/x'), (error) => {
        assert.ok(error instanceof RequestError);
        assert.equal(error.code, code);
        assert.match(error.message, message);
        assert.ok(!error.message.includes('<html>'));
        return true;
      });
    });

  it('asks for a login when the session has ended', async () => {
    let count = 0;
    const client = clientOf(
      () => Response.json({ code: 16, message: 'no session' }, { status: 401 }),
      () => {
        count++;
      },
    );
    await assert.rejects(client.get('/v1/x'), { code: 'UNAUTHENTICATED' });
    assert.equal(count, 1);
  });

  it('explains a broken connection and an abort', async () => {
    const broken = clientOf(() => Promise.reject(new TypeError('Failed to fetch')));
    await assert.rejects(broken.get('/v1/x'), { code: 'UNAVAILABLE' });
    const controller = new AbortController();
    controller.abort();
    const aborted = clientOf((request) => {
      request.signal.throwIfAborted();
      return Response.json({});
    });
    await assert.rejects(aborted.get('/v1/x', { signal: controller.signal }), (error) => isAborted(error));
  });

  it('streams results until the server reports an error', async () => {
    const events = [
      { result: { n: 1 } },
      { result: { n: 2 } },
      { error: { grpc_code: 7, http_code: 403, message: 'no' } },
    ];
    const client = clientOf(
      () => new Response(streamOf(...events.map((event) => `data: ${JSON.stringify(event)}\n\n`))),
    );
    const seen: unknown[] = [];
    await assert.rejects(
      async () => {
        for await (const item of client.stream('/v1/stream/x')) seen.push(item);
      },
      { code: 'PERMISSION_DENIED' },
    );
    assert.deepEqual(seen, [{ n: 1 }, { n: 2 }]);
  });
});

const VISIBLE: PageState = {
  untilVisible: async () => undefined,
  hiddenSignal: () => new AbortController().signal,
};

describe('follow', () => {
  it('opens the stream again, and waits longer after each failure', async () => {
    const controller = new AbortController();
    const pauses: number[] = [];
    const live: boolean[] = [];
    let round = 0;
    await follow<number>({
      async *open() {
        round++;
        if (round < 4) throw new RequestError('UNAVAILABLE', 'gone', 502);
        yield round;
      },
      onMessage: () => controller.abort(),
      onFailure: (failure) => live.push(failure === undefined),
      signal: controller.signal,
      page: VISIBLE,
      sleep: async (time) => {
        pauses.push(time);
      },
    });
    assert.equal(pauses.length, 3);
    assert.ok((pauses[2] ?? 0) > (pauses[0] ?? 0));
    assert.deepEqual(live, [false, false, false, true]);
  });

  it('gives up when the server refuses it for good', async () => {
    const refused = follow({
      // biome-ignore lint/correctness/useYield: it fails before the first message.
      async *open() {
        throw new RequestError('PERMISSION_DENIED', 'no', 403);
      },
      onMessage: () => undefined,
      signal: new AbortController().signal,
      page: VISIBLE,
    });
    await assert.rejects(refused, { code: 'PERMISSION_DENIED' });
  });

  it('closes the stream while nobody looks', async () => {
    const controller = new AbortController();
    const hidden = new AbortController();
    let opened = 0;
    let wasAsked = false;
    const done = follow<number>({
      async *open(signal) {
        opened++;
        yield opened;
        await wait(60_000, signal);
      },
      onMessage: (message) => (message === 1 ? hidden.abort() : controller.abort()),
      signal: controller.signal,
      page: {
        hiddenSignal: () => (opened === 0 ? hidden.signal : new AbortController().signal),
        untilVisible: async () => {
          wasAsked = true;
        },
      },
    });
    await done;
    assert.ok(wasAsked);
    assert.equal(opened, 2);
  });
});

describe('loadAndFollow', () => {
  it('loses no change that comes while the first state is loaded', async () => {
    let send: (value: string) => void = () => undefined;
    async function* open(): AsyncGenerator<string> {
      yield await new Promise<string>((resolve) => {
        send = resolve;
      });
    }
    const load = async (): Promise<string> => {
      await nextTurn();
      send('changed');
      return 'loaded';
    };
    assert.deepEqual(await collect(loadAndFollow(load, open, new AbortController().signal)), [
      'loaded',
      'changed',
    ]);
  });
  it('closes the stream when loading fails', async () => {
    let signal: AbortSignal | undefined;
    async function* open(attempt: AbortSignal): AsyncGenerator<string> {
      signal = attempt;
      yield 'never seen';
    }
    const all = collect(
      loadAndFollow(() => Promise.reject(new Error('no')), open, new AbortController().signal),
    );
    await assert.rejects(all, /no/);
    assert.ok(signal?.aborted);
  });
});
