/** Tokens for EKS that are not there at the first attempt, as in `aws_test.go`. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { eksToken } from '../../src/cloud/eks-token.ts';
import type { CloudSend } from '../../src/cloud/http.ts';
import { temporaryDirectory } from '../git/support.ts';
import { answerCall, awsCall } from './fake-aws.ts';

const tokenFile = join(temporaryDirectory(), 'token');
writeFileSync(tokenFile, 'throwaway');
const env = {
  HOME: '/nonexistent',
  AWS_REGION: 'eu-west-1',
  AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/pod',
  AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile,
};

/** STS refuses the first requests. */
class LateAws {
  requests = 0;
  readonly #failures: number;

  constructor(failures: number) {
    this.#failures = failures;
  }

  readonly send: CloudSend = async ({ body = '' }) => {
    const isReady = ++this.requests > this.#failures;
    const answer = isReady ? answerCall(awsCall('POST', '/', String(body))) : { status: 403, body: '' };
    return { status: answer.status, statusText: `${answer.status}`, headers: {}, text: answer.body };
  };
}

describe('the token for EKS', () => {
  for (const attempts of [1, 3]) {
    it(`arrives at attempt ${attempts}`, async () => {
      const fake = new LateAws(attempts - 1);
      const options = { env, clusterName: 'guestbook', send: fake.send, signal: undefined };
      const { token, expiresAt } = await eksToken(options, { timeoutMs: 10_000, intervalMs: 1 });
      assert.equal(fake.requests, attempts);
      assert.match(token, /^k8s-aws-v1\.[A-Za-z0-9_-]+$/);
      assert.ok(Math.abs(expiresAt - Date.now() - 14 * 60_000) < 5000);
    });
  }

  it('is given up at the time limit, with the last reason', async () => {
    const options = { env, clusterName: '', send: new LateAws(Infinity).send, signal: undefined };
    await assert.rejects(eksToken(options, { timeoutMs: 300, intervalMs: 1000 }), {
      code: 'TIMEOUT',
      message:
        /^timeout while trying to get signed aws request: last error: error presigning AWS request: .* StatusCode: 403/,
    });
  });

  it('is given up when the caller does', async () => {
    const options = { env, clusterName: '', send: new LateAws(Infinity).send, signal: AbortSignal.abort() };
    await assert.rejects(eksToken(options), { code: 'ABORTED' });
  });
});
