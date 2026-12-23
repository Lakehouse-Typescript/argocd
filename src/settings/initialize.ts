/** The first start of the API server: password of the admin, key for session tokens and TLS certificate. */
import { randomBytes, randomInt } from 'node:crypto';
import { hashPassword } from '../auth/password.ts';
import { isArgoError } from '../errors.ts';
import { type Logger, silentLogger } from '../log.ts';
import { type Account, ADMIN_USERNAME } from './accounts.ts';
import { generateSelfSigned } from './key-pair.ts';
import { SECRET, type SettingsManager } from './manager.ts';
import type { ServerSettings } from './server-settings.ts';

const INITIAL_PASSWORD_SECRET = 'argocd-initial-admin-secret';
const INITIAL_PASSWORD_LENGTH = 16;
const LETTERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-';

/** Options of {@link initializeSettings}. */
export interface InitializeOptions {
  /** The server does not use TLS, so it needs no certificate. */
  readonly insecure?: boolean;
  readonly logger?: Logger;
  readonly signal?: AbortSignal;
}

/**
 * Creates what is missing and returns the complete settings. The initial password of the admin is stored in the secret
 * `argocd-initial-admin-secret`. What is there already stays.
 */
export async function initializeSettings(
  manager: SettingsManager,
  options: InitializeOptions = {},
): Promise<ServerSettings> {
  const { insecure = false, logger = silentLogger, signal } = options;
  await manager.updateAccount(
    ADMIN_USERNAME,
    (admin) => initializeAdmin(manager, admin, logger, signal),
    signal,
  );

  const { settings, problems } = manager.readSettings();
  // An error that is not about something missing is not ours to repair, unless the server was never set up.
  if (problems.length > 0 && settings.hasServerSignature) throw problems[0];
  const changes = new Map<string, string | Buffer | undefined>();
  if (!settings.hasServerSignature) {
    // The key is the text itself, as in the original.
    changes.set('server.secretkey', randomBytes(32).toString('base64'));
    logger.info('Initialized server signature');
  }
  if (settings.certificateIsExternal || (insecure && settings.certificate === undefined)) {
    changes.set('tls.crt', undefined);
    changes.set('tls.key', undefined);
  } else if (settings.certificate === undefined) {
    const { certificate, privateKey } = await generateSelfSigned({
      hosts: ['localhost', ...serverNames(manager.getNamespace())],
      organization: 'Argo CD',
    });
    changes.set('tls.crt', certificate);
    changes.set('tls.key', privateKey);
    logger.info('Initialized TLS certificate');
  }
  try {
    await manager.updateSecret(SECRET, changes, signal);
  } catch (error) {
    if (!isArgoError(error, 'CONFLICT')) throw error;
    logger.warn('conflict when initializing settings. assuming updated by another replica');
    await manager.store.refresh('Secret', SECRET, signal);
  }
  return manager.getSettings();
}

const serverNames = (namespace: string): string[] => [
  'argocd-server',
  `argocd-server.${namespace}`,
  `argocd-server.${namespace}.svc`,
  `argocd-server.${namespace}.svc.cluster.local`,
];

async function initializeAdmin(
  manager: SettingsManager,
  admin: Account,
  logger: Logger,
  signal: AbortSignal | undefined,
): Promise<Account> {
  if (!admin.enabled) {
    logger.info('admin disabled');
    return admin;
  }
  const passwordMtime = admin.passwordMtime ?? new Date();
  if (admin.passwordHash !== '') {
    if (admin.passwordMtime === undefined) logger.info('Initialized admin mtime');
    return { ...admin, passwordMtime };
  }
  const password = Array.from(
    { length: INITIAL_PASSWORD_LENGTH },
    () => LETTERS[randomInt(LETTERS.length)],
  ).join('');
  const passwordHash = await hashPassword(password);
  await manager.updateSecret(INITIAL_PASSWORD_SECRET, new Map([['password', password]]), signal);
  logger.info('Initialized admin password');
  return { ...admin, passwordHash, passwordMtime: new Date() };
}
