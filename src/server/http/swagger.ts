/** The description of the REST API: `/swagger.json`, and `/swagger-ui` to read it. */
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { type HttpHandler, respondText } from '../../rpc/index.ts';
import { swaggerPage } from './swagger-page.ts';

const DESCRIPTION = new URL('../../../assets/swagger.json.gz', import.meta.url);

function forbidFrames(response: ServerResponse): void {
  response.setHeader('x-frame-options', 'DENY');
  response.setHeader('content-security-policy', "frame-ancestors 'none'");
}

/** The handlers for the paths of the documentation. */
export function swaggerHandlers(): Record<string, HttpHandler> {
  return {
    '/swagger.json': async (request, response) => {
      forbidFrames(response);
      let description: Buffer;
      try {
        description = await readFile(DESCRIPTION);
      } catch {
        respondText(response, 404, 'The description of the API is not installed');
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.setHeader('vary', 'Accept-Encoding');
      if (/\bgzip\b/.test(String(request.headers['accept-encoding'] ?? '')))
        response.setHeader('content-encoding', 'gzip');
      else description = await promisify(gunzip)(description);
      response.end(description);
    },
    '/swagger-ui': (_request, response) => {
      forbidFrames(response);
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(swaggerPage);
    },
  };
}
