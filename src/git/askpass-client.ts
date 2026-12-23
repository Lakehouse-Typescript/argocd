/**
 * The program that `git` calls to ask for a user name or password (`GIT_ASKPASS`). It is started for every prompt,
 * so it uses nothing but Node itself: a full gRPC library would take longer to load than the call.
 */
import { connect, constants } from 'node:http2';
import { connect as connectSocket } from 'node:net';

const prompt = process.argv[2] ?? '';
const nonce = process.env['ARGOCD_GIT_ASKPASS_NONCE'] ?? '';
const socketPath = process.env['ARGOCD_ASK_PASS_SOCK'] ?? '/tmp/reposerver-ask-pass.sock';

const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

/** Reads the strings of a protobuf message that has only short string fields. */
function readStrings(message: Buffer): Map<number, string> {
  const fields = new Map<number, string>();
  for (let offset = 0; offset < message.length; ) {
    const field = (message[offset++] ?? 0) >> 3;
    let length = 0;
    for (let shift = 0; shift < 32; shift += 7) {
      const byte = message[offset++] ?? 0;
      length |= (byte & 127) << shift;
      if (byte < 128) break;
    }
    fields.set(field, message.toString('utf8', offset, offset + length));
    offset += length;
  }
  return fields;
}

const field = prompt.startsWith('Username') ? 1 : prompt.startsWith('Password') ? 2 : 0;
if (field === 0) fail(`unknown credential type '${prompt}'`);
if (nonce === '') fail('ARGOCD_GIT_ASKPASS_NONCE is not set');

const session = connect('http://localhost', { createConnection: () => connectSocket(socketPath) });
session.on('error', (error) => fail(error.message));
const stream = session.request({
  [constants.HTTP2_HEADER_METHOD]: 'POST',
  [constants.HTTP2_HEADER_PATH]: '/askpass.AskPassService/GetCredentials',
  [constants.HTTP2_HEADER_CONTENT_TYPE]: 'application/grpc',
  [constants.HTTP2_HEADER_TE]: 'trailers',
});
const text = Buffer.from(nonce);
const request = Buffer.concat([Buffer.from([0, 0, 0, 0, text.length + 2, 10, text.length]), text]);
const chunks: Buffer[] = [];
let status: Record<string, unknown> = {};
stream.on('response', (headers) => {
  status = headers;
});
stream.on('trailers', (trailers) => {
  status = trailers;
});
stream.on('data', (chunk: Buffer) => chunks.push(chunk));
stream.on('error', (error) => fail(error.message));
stream.on('end', () => {
  if (status['grpc-status'] !== '0')
    fail(decodeURIComponent(String(status['grpc-message'] ?? 'request failed')));
  const answer = Buffer.concat(chunks).subarray(5);
  process.stdout.write(`${readStrings(answer).get(field) ?? ''}\n`, () => session.close());
});
stream.end(request);
