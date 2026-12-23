/** Counting of failed logins, so that nobody can try many passwords. */

import { randomInt } from 'node:crypto';
import { type Environment, EnvironmentReader } from '../env.ts';
import { type Logger, silentLogger } from '../log.ts';
import { ADMIN_USERNAME } from '../settings/accounts.ts';

interface Attempts {
  readonly count: number;
  /** Milliseconds since 1970. */
  readonly lastFailedAt: number;
}

/** Failed logins by user name, in the memory of this process as in the original. */
export class LoginAttempts {
  readonly #failures = new Map<string, Attempts>();
  readonly #maxFailures: number;
  readonly #maxEntries: number;
  /** 0 never forgets. */
  readonly #windowMs: number;
  readonly #logger: Logger;

  /** @param env `ARGOCD_SESSION_FAILURE_MAX_FAIL_COUNT`, `..._FAILURE_WINDOW_SECONDS` and `..._MAX_CACHE_SIZE`. */
  constructor(env: Environment = process.env, logger: Logger = silentLogger) {
    const read = new EnvironmentReader(env);
    this.#maxFailures = read.integer('ARGOCD_SESSION_FAILURE_MAX_FAIL_COUNT', 5, 1);
    this.#maxEntries = read.integer('ARGOCD_SESSION_MAX_CACHE_SIZE', 10_000, 1);
    this.#windowMs = read.integer('ARGOCD_SESSION_FAILURE_WINDOW_SECONDS', 300) * 1000;
    this.#logger = logger;
  }

  /** How often the user failed since the last success. */
  countOf(username: string): number {
    return this.#failures.get(username)?.count ?? 0;
  }

  /** True when the user has to wait before the next login. */
  isBlocked(username: string): boolean {
    const attempts = this.#failures.get(username);
    return attempts !== undefined && attempts.count >= this.#maxFailures && !this.#isOver(attempts);
  }

  #isOver({ lastFailedAt }: Attempts): boolean {
    return this.#windowMs > 0 && Date.now() - lastFailedAt > this.#windowMs;
  }

  /** Remembers a login with a wrong name or password. */
  addFailure(username: string): void {
    this.#forgetOld();
    // Made-up names must not fill the memory.
    if (this.#failures.size >= this.#maxEntries) this.#removeAny(username);
    const count = this.countOf(username) + 1;
    this.#failures.set(username, { count, lastFailedAt: Date.now() });
    this.#logger.warn(`User ${username} failed login ${count} time(s)`);
  }

  /** Forgets the failures of a user who has logged in. */
  addSuccess(username: string): void {
    this.#forgetOld();
    this.#failures.delete(username);
  }

  #forgetOld(): void {
    for (const [username, attempts] of this.#failures)
      if (this.#isOver(attempts)) this.#failures.delete(username);
  }

  /** Never removes `admin`: else somebody could reset its count with many other names. */
  #removeAny(username: string): void {
    const others = [...this.#failures.keys()].filter((name) => name !== ADMIN_USERNAME && name !== username);
    const chosen = others[others.length > 0 ? randomInt(others.length) : 0];
    if (chosen === undefined) return;
    this.#failures.delete(chosen);
    this.#logger.warn(
      `Session cache size exceeds ${this.#maxEntries} entries, removed entry of user ${chosen}`,
    );
  }
}
