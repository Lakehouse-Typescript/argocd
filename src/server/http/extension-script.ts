/** The scripts of extensions of the user interface as one: `/extensions.js`. */
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../../errors.ts';
import type { Logger } from '../../log.ts';
import { fileErrorCode } from '../../repo/files.ts';
import { compressedBody } from '../../rpc/compression.ts';
import { type HttpHandler, respondText } from '../../rpc/index.ts';

const EXTENSION = /^extension(.*)\.js$/;

/** Paths of all extensions in a directory and those below it, sorted by name. Links are not followed. */
async function findExtensions(directory: string): Promise<{ path: string; name: string }[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  const found = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await findExtensions(path)));
    else if (entry.isFile() && EXTENSION.test(entry.name)) found.push({ path, name: entry.name });
  }
  return found;
}

async function readRegularFile(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

/** All extensions as one script, in which a broken one does not keep the others from loading. */
export async function extensionScript(directory: string): Promise<string> {
  let script = '';
  for (const { path, name } of await findExtensions(directory)) {
    const source = await readRegularFile(path);
    script += `// source: ${path}/${name} \ntry {\n${source}\n} catch(e) { console.error('Extension ${name} failed to load:', e); }\n`;
  }
  return script;
}

/** Makes the handler of `/extensions.js`. A missing directory is one without extensions, and so is an empty name. */
export function createExtensionScriptHandler(
  directory: string,
  { gzip, logger }: { readonly gzip: boolean; readonly logger: Logger },
): HttpHandler {
  return async (request, response) => {
    let script = '';
    try {
      if (directory !== '') script = await extensionScript(directory);
    } catch (error) {
      if (fileErrorCode(error) !== 'ENOENT') {
        logger.error(`Failed to walk extensions directory: ${errorMessage(error)}`);
        respondText(response, 500, 'Internal error');
        return;
      }
    }
    response.setHeader('content-type', 'application/javascript');
    const body = gzip ? compressedBody(request, response) : response;
    body.end(script);
  };
}
