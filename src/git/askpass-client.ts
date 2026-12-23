/** The program that `git` calls to ask for a user name or password (`GIT_ASKPASS`). */
import { readCredential } from './askpass-call.ts';

try {
  process.stdout.write(`${await readCredential(process.argv[2] ?? '', process.env)}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
