import type { Logger } from '../log.ts';

/** The number of groups to hydrate at the same time for a configured one, which must not stop hydration altogether. */
export function hydrationProcessors(configured: number, logger: Logger): number {
  if (configured >= 1) return configured;
  logger.warn(
    `hydration-processors was set to ${configured}; hydration requires at least one worker, using 1 instead`,
  );
  return 1;
}
