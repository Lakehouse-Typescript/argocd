/** `argocd admin initial-password` and `redis-initial-password`. */

import { randomInt } from 'node:crypto';
import { hasReason } from '../../../cluster/api-error.ts';
import { ArgoError } from '../../../errors.ts';
import { secretData } from '../../../settings/objects.ts';
import { kubeNamespace, openKube } from '../../kube.ts';
import { kubeFlags } from '../../kube-flags.ts';
import { command } from '../../parser/command.ts';

import { SECRETS } from './common.ts';

/** `argocd admin initial-password` */
export const initialPasswordCommand = command({
  use: 'initial-password',
  short: 'Prints initial password to log in to Argo CD for the first time',
  flags: {},
  persistentFlags: kubeFlags,
  run: async (cli) => {
    const { client, namespace } = openKube(cli);
    const options = { namespace, signal: cli.signal };
    const secret = await client.get(SECRETS, 'argocd-initial-admin-secret', options);
    const password = secretData(secret).get('password');
    if (password === undefined) return;
    cli.printLine(password);
    cli.printLine(
      '\n This password must be only used for first time login. We strongly recommend you update the password using `argocd account update-password`.',
    );
  },
});

const REDIS_SECRET = 'argocd-redis';
const REDIS_KEY = 'auth';

/** `argocd admin redis-initial-password` */
export const redisPasswordCommand = command({
  use: 'redis-initial-password',
  short: 'Ensure the Redis password exists, creating a new one if necessary.',
  flags: {},
  persistentFlags: kubeFlags,
  run: async (cli) => {
    const namespace = kubeNamespace(cli);
    cli.printLine(
      `Checking for initial Redis password in secret ${namespace}/${REDIS_SECRET} at key ${REDIS_KEY}. `,
    );
    const { client } = openKube(cli);
    const options = { namespace, signal: cli.signal };
    try {
      await client.create(SECRETS, redisSecret(namespace), options);
    } catch (error) {
      if (!hasReason(error, 'AlreadyExists')) throw error;
    }
    cli.printLine(`Argo CD Redis secret state confirmed: secret name ${REDIS_SECRET}.`);
    const secret = await client.get(SECRETS, REDIS_SECRET, options);
    if (!secretData(secret).has(REDIS_KEY))
      throw new ArgoError('NOT_FOUND', `key ${REDIS_KEY} doesn't exist in secret ${REDIS_SECRET}. \n`);
    cli.printLine('Password secret is configured properly.');
  },
});

const redisSecret = (namespace: string) => ({
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: { name: REDIS_SECRET, namespace },
  data: { [REDIS_KEY]: Buffer.from(randomPassword()).toString('base64') },
  type: 'Opaque',
});

const LETTERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-';

const randomPassword = (): string =>
  Array.from({ length: 16 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
