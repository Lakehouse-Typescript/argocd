/** Fields of generated Applications that others may change: `ignoreApplicationDifferences`. */
import type { Application, ApplicationSetSpec } from '../../api/types.ts';
import { createNormalizer } from '../../diff/ignore.ts';
import { wrapError } from '../../errors.ts';
import { cloneJson } from '../../json/index.ts';
import type { Logger } from '../../log.ts';
import { normalizeApplicationSpec } from '../../project/validate-application.ts';
import { decode, encode, sameStruct } from '../schema.ts';
import { API_VERSION } from './objects.ts';

/** Writes a spec as the application controller does, so that the two do not fight about empty fields. */
export const normalizeApplication = (application: Application): Application => ({
  ...application,
  spec: normalizeApplicationSpec(application.spec),
});

/** Leaves out the differences that do not matter. */
export interface Comparison {
  /** Both without the fields to ignore. Their specs have to be normalized. */
  comparable(live: Application, desired: Application): { live: Application; desired: Application };
}

/** Creates the {@link Comparison} for the rules of an ApplicationSet. */
export function createComparison(
  rules: ApplicationSetSpec['ignoreApplicationDifferences'],
  logger: Logger,
): Comparison {
  if (!rules || rules.length === 0) return { comparable: (live, desired) => ({ live, desired }) };
  const ignores = rules.map((rule) => ({ ...rule, group: 'argoproj.io', kind: 'Application' }));
  let removeIgnored: ReturnType<typeof createNormalizer> | undefined;
  const clean = (application: Application): Application => {
    // Generated Applications do not say what they are, but the rules look at that.
    const object = {
      ...cloneJson({ ...encode(application, 'Application') }),
      apiVersion: API_VERSION,
      kind: 'Application',
    };
    let rest: object;
    try {
      // Invalid rules must only fail when something is compared.
      removeIgnored ??= createNormalizer(ignores, new Map(), { logger });
      rest = removeIgnored(object);
    } catch (error) {
      throw wrapError('failed to normalize application spec', error);
    }
    const { apiVersion: _version, kind: _kind, ...cleaned } = decode(rest, 'Application');
    const { apiVersion, kind } = application;
    // Without an ignored field, the object that had it may be empty.
    return normalizeApplication({ ...(apiVersion && { apiVersion }), ...(kind && { kind }), ...cleaned });
  };
  return {
    comparable(live, desired) {
      try {
        const { operation: _, ...cleaned } = clean(desired);
        const { operation, metadata } = desired;
        const { name, namespace } = metadata;
        return {
          live: clean(live),
          desired: {
            ...cleaned,
            ...(operation && { operation }),
            metadata: { ...cleaned.metadata, ...(name && { name }), ...(namespace && { namespace }) },
          },
        };
      } catch (error) {
        throw wrapError('failed to apply ignore differences', error);
      }
    },
  };
}

/** True when an Application does not have to be written because of its spec. Throws when a rule is invalid. */
export function sameSpec(comparison: Comparison, live: Application, desired: Application): boolean {
  const compared = comparison.comparable(normalizeApplication(live), normalizeApplication(desired));
  return sameStruct(compared.live.spec, compared.desired.spec);
}
