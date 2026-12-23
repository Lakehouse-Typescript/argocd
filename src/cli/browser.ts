/** Opens web pages in the browser of the user. */
import { spawn } from 'node:child_process';
import { ArgoError, errorMessage } from '../errors.ts';

/** The program that opens a URL, and its arguments before the URL. */
function opener(): [file: string, args: string[]] {
  if (process.platform === 'darwin') return ['open', []];
  if (process.platform === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler']];
  return ['xdg-open', []];
}

/** Opens a URL and does not wait for the browser. Only takes web addresses, because the URL comes from a server. */
export function startBrowser(url: string): Promise<void> {
  const [file, args] = opener();
  const { protocol, href } = new URL(url);
  if (protocol !== 'http:' && protocol !== 'https:')
    throw new ArgoError('INVALID_ARGUMENT', `cannot open a URL with the protocol ${protocol}`);
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args, href], { stdio: 'ignore', detached: true });
    child.once('error', (error: NodeJS.ErrnoException) => {
      const reason = error.code === 'ENOENT' ? 'executable file not found in $PATH' : errorMessage(error);
      reject(new ArgoError('UNAVAILABLE', `exec: "${file}": ${reason}`, { cause: error }));
    });
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
