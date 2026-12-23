/** Serves gRPC-Web: gRPC in HTTP/1 requests, with the trailers at the end of the body. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CallScope, canceled, type ServerCall } from './call.ts';
import type { Dispatcher } from './dispatch.ts';
import { frame, MAX_MESSAGE_SIZE, TRAILER_FLAG, writeTo } from './frames.ts';
import { type HttpHandler, respondText } from './http.ts';
import {
  answerCall,
  answerEncoding,
  type MessageLimits,
  metadataOf,
  statusHeaders,
  timeoutOf,
  timeoutProblem,
  toHeaders,
} from './incoming.ts';
import { rawPath, unescapePath } from './url.ts';

/** The content type of gRPC-Web requests that the original answers. */
export const GRPC_WEB_TYPE = 'application/grpc-web+proto';

/** Answers requests with the content type {@link GRPC_WEB_TYPE}. */
export function grpcWebHandler(dispatcher: Dispatcher, limits: MessageLimits = {}): HttpHandler {
  const maxSize = limits.maxMessageSize ?? MAX_MESSAGE_SIZE;
  return async (request, response) => {
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      respondText(response, 405, `invalid gRPC request method ${JSON.stringify(request.method)}`);
      return;
    }
    const problem = timeoutProblem(request.headers);
    if (problem !== undefined) {
      respondText(response, 400, `malformed grpc-timeout: ${problem}`);
      return;
    }
    await serve(request, response, dispatcher, maxSize);
  };
}

async function serve(
  request: IncomingMessage,
  response: ServerResponse,
  dispatcher: Dispatcher,
  maxSize: number,
): Promise<void> {
  const encoding = String(request.headers['grpc-encoding'] ?? '');
  const scope = new CallScope(timeoutOf(request.headers));
  response.once('close', () => scope.abort(canceled()));
  const sendHeaders = (headers: Record<string, string | string[]>): void => {
    if (response.headersSent) return;
    const names = [...Object.keys(headers), 'content-type', 'grpc-status', 'grpc-message'];
    response.writeHead(200, {
      ...headers,
      'content-type': GRPC_WEB_TYPE,
      'access-control-expose-headers': names.join(', '),
    });
  };
  const headersOf = (call: ServerCall | undefined): Record<string, string | string[]> => ({
    ...(answerEncoding(encoding) === '' ? {} : { 'grpc-encoding': encoding }),
    ...toHeaders(call?.headers),
  });
  const { status, call } = await answerCall(dispatcher, {
    path: unescapePath(rawPath(request)),
    encoding,
    metadata: metadataOf(request.rawHeaders),
    peer: { address: request.socket.remoteAddress ?? '', port: request.socket.remotePort ?? 0 },
    scope,
    maxSize,
    body: request.iterator({ destroyOnReturn: false }),
    send(bytes, from) {
      sendHeaders(headersOf(from));
      return writeTo(response, bytes);
    },
  });
  if (response.destroyed) return;
  const trailers = { ...statusHeaders(status), ...toHeaders(call?.trailers) };
  if (response.headersSent) response.end(trailerFrame(trailers));
  else {
    // A call without any response has its status in the headers.
    sendHeaders({ ...headersOf(call), ...trailers });
    response.end();
  }
}

/** The last frame of a body, which holds the trailers. */
function trailerFrame(trailers: Record<string, string | string[]>): Buffer {
  const lines = Object.entries(trailers)
    .flatMap(([name, values]) => [values].flat().map((value) => `${name}: ${value}\r\n`))
    .sort();
  return frame(Buffer.from(lines.join('')), TRAILER_FLAG);
}
