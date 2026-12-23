import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { encodeCommand, RedisReplyError, type Reply, ReplyParser } from '../../src/cache/resp.ts';

const MAX = 1024 * 1024;

/** Feeds data in pieces and shows the replies with readable values. */
function parse(data: string | Buffer, pieceSize = Infinity, maxSize = MAX): unknown[] {
  const bytes = Buffer.from(data);
  const replies: Reply[] = [];
  const parser = new ReplyParser((reply) => replies.push(reply), maxSize);
  for (let at = 0; at < bytes.length; at += pieceSize) parser.push(bytes.subarray(at, at + pieceSize));
  return replies.map(readable);
}

function readable(reply: Reply): unknown {
  if (Buffer.isBuffer(reply)) return { bytes: reply.toString() };
  if (Array.isArray(reply)) return reply.map(readable);
  return reply instanceof RedisReplyError ? { error: reply.message, kind: reply.kind } : reply;
}

test('commands are written with byte lengths, bytes as they are', () => {
  const text = (parts: (string | Uint8Array)[]): string =>
    Buffer.concat(parts.map((it) => Buffer.from(it))).toString('latin1');
  deepEqual(encodeCommand(['GET', 'grün']), ['*2\r\n$3\r\nGET\r\n$5\r\ngrün\r\n']);
  const bytes = Buffer.from([0, 13, 10, 255]);
  const parts = encodeCommand(['SET', 'key', bytes, 'PX', '5']);
  equal(parts.length, 3);
  equal(parts[1], bytes);
  equal(text(parts), '*5\r\n$3\r\nSET\r\n$3\r\nkey\r\n$4\r\n\0\r\n\xff\r\n$2\r\nPX\r\n$1\r\n5\r\n');
  // Half a character must not make the lengths wrong.
  equal(text(encodeCommand(['\ud800'])), '*1\r\n$3\r\n\xef\xbf\xbd\r\n');
});

test('replies can be cut anywhere', () => {
  const data = [
    '+OK\r\n',
    '-WRONGTYPE Operation against a key\r\n',
    ':-42\r\n',
    '$5\r\nhello\r\n',
    '$0\r\n\r\n',
    '$-1\r\n',
    '*-1\r\n',
    '*0\r\n',
    '*3\r\n$7\r\nmessage\r\n*2\r\n:1\r\n-ERR inner\r\n*1\r\n*0\r\n',
    '$8\r\na\r\nb\r\nc\n\r\n',
    '+grün\r\n',
  ].join('');
  const expected = [
    'OK',
    { error: 'WRONGTYPE Operation against a key', kind: 'WRONGTYPE' },
    -42,
    { bytes: 'hello' },
    { bytes: '' },
    null,
    null,
    [],
    [{ bytes: 'message' }, [1, { error: 'ERR inner', kind: 'ERR' }], [[]]],
    { bytes: 'a\r\nb\r\nc\n' },
    'grün',
  ];
  for (let size = 1; size <= Buffer.byteLength(data); size++)
    deepEqual(parse(data, size), expected, `in pieces of ${size}`);
});

test('anything else is refused', () => {
  const cases: [string, RegExp][] = [
    ['hello\r\n', /type is unknown/],
    ['\r\n', /line does not end properly/],
    ['+OK\n', /line does not end properly/],
    [':12a\r\n', /number is malformed/],
    [':\r\n', /number is malformed/],
    ['$-2\r\n', /length is malformed/],
    ['$1e3\r\n', /length is malformed/],
    ['*99999999999\r\n', /length is malformed/],
    ['$3\r\nabcde', /text does not end properly/],
    ['%1\r\n+a\r\n+b\r\n', /type is unknown/],
  ];
  for (const [data, problem] of cases) {
    throws(() => parse(data), { code: 'UNAVAILABLE', message: problem }, JSON.stringify(data));
    throws(() => parse(data, 1), { code: 'UNAVAILABLE', message: problem }, JSON.stringify(data));
  }
});

test('the size of a reply is limited, also when it only claims to be large', () => {
  throws(() => parse('$1048577\r\n'), /larger than 1048576 bytes/);
  throws(() => parse('*1000000\r\n'), /larger than 1048576 bytes/);
  throws(() => parse(`*30000\r\n${':1\r\n'.repeat(30_000)}`), /larger than 1048576 bytes/);
  const big = 'x'.repeat(600_000);
  throws(() => parse(`*2\r\n$600000\r\n${big}\r\n$600000\r\n`), /larger than 1048576 bytes/);
  // The limit is for one reply, not for all of them.
  equal(parse(`$600000\r\n${big}\r\n`.repeat(3)).length, 3);
  throws(() => parse(`+${'x'.repeat(70_000)}`, 1000), /line is too long/);
  throws(() => parse(`-${'x'.repeat(70_000)}\r\n`), /line is too long/);
  deepEqual(parse(`${'*1\r\n'.repeat(8)}:1\r\n`), [[[[[[[[[1]]]]]]]]]);
  throws(() => parse('*1\r\n'.repeat(9)), /nested too deeply/);
});

test('a line in tiny pieces takes no quadratic time', () => {
  const start = performance.now();
  throws(() => parse('x'.repeat(100_000), 1), /line is too long/);
  ok(performance.now() - start < 1_000);
});

test('refusals do not repeat what was sent', () => {
  const message = "ERR unknown command 'HELLO', with args beginning with: '2' 'AUTH' 'default' 'secret'";
  deepEqual(parse(`-${message}\r\n`), [{ error: "ERR unknown command 'HELLO'", kind: 'ERR' }]);
});
