/** `argocd-git-ask-pass` answers `git` like the original. */
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import type { Environment } from '../../src/env.ts';
import { AskPassServer } from '../../src/git/askpass.ts';
import { messagesOf, type Outcome, runProgram } from './support.ts';

async function ask(t: TestContext, args: readonly string[], env: Environment = {}): Promise<Outcome> {
  const server = await AskPassServer.start();
  t.after(() => server.close());
  const id = server.add('jane', 'pässword with spaces');
  return runProgram('argocd-git-ask-pass', args, { env: { ...server.environment(id), ...env } });
}

describe('argocd-git-ask-pass', () => {
  it('prints the user name', async (t) => {
    const answer = await ask(t, ["Username for 'https://git.example.com': "]);
    assert.deepEqual(answer, { status: 0, stdout: 'jane\n', stderr: '' });
  });

  it('prints the password', async (t) => {
    const answer = await ask(t, ["Password for 'https://jane@git.example.com': "]);
    assert.deepEqual(answer, { status: 0, stdout: 'pässword with spaces\n', stderr: '' });
  });

  for (const [args, env, message] of [
    [['Other'], {}, "unknown credential type 'Other'"],
    [[], {}, 'expected 1 argument, got 0'],
    [['a', 'b'], {}, 'expected 1 argument, got 2'],
    [['Username'], { ARGOCD_GIT_ASKPASS_NONCE: '' }, 'ARGOCD_GIT_ASKPASS_NONCE is not set'],
    [['Username'], { ARGOCD_GIT_ASKPASS_NONCE: 'unknown' }, 'unknown nonce'],
    [['Username'], { ARGOCD_ASK_PASS_SOCK: '/nowhere' }, 'connect ENOENT /nowhere'],
  ] as const) {
    it(`fails with "${message}"`, async (t) => {
      const { status, stdout, stderr } = await ask(t, args, env);
      assert.equal(status, 20);
      assert.equal(stdout, '');
      assert.deepEqual(messagesOf(stderr), [message]);
    });
  }
});
