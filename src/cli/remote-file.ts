/** Files that the user names by a path or by a URL. */
import { sendFollowingRedirects } from '../auth/http-client.ts';
import type { Cli } from './cli.ts';
import { createSender } from './http.ts';

const isUrl = (location: string): boolean => /^https?:\/\//i.test(location) && URL.canParse(location);

/** Reads a text from a file or from a web server. */
export async function readFileOrUrl(cli: Cli, location: string): Promise<string> {
  if (!isUrl(location)) return cli.readFile(location);
  const send = createSender(cli, { isInsecure: false });
  return (await sendFollowingRedirects(send, { method: 'GET', url: location })).body;
}

/** Reads all of standard input. */
export async function readInput({ io }: Cli): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of io.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}
