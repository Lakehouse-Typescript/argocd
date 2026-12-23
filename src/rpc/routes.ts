/** Finds the method for a REST request. The path templates come from the annotations in the .proto files. */
import type { MethodType, Route, ServiceType } from './schema.ts';

/** What {@link RouteTable.find} has found. */
export interface FoundRoute {
  readonly method: MethodType;
  readonly route: Route;
  /** Values for fields of the request, by the paths of the fields. */
  readonly parameters: ReadonlyMap<string, string>;
}

interface Pattern {
  readonly method: MethodType;
  readonly route: Route;
  readonly segments: readonly Segment[];
}

type Segment =
  | { readonly text: string }
  /** `isRest`: takes all segments up to the end, also none. */
  | { readonly field: string; readonly isRest: boolean };

/** All routes of some services. */
export class RouteTable {
  readonly #patterns: readonly Pattern[];

  constructor(services: readonly ServiceType[]) {
    this.#patterns = services.flatMap(({ methods }) =>
      methods.flatMap((method) =>
        method.routes.map((route) => ({
          method,
          route,
          segments: route.path.split('/').slice(1).map(segmentOf),
        })),
      ),
    );
  }

  /** The first route that fits, or the HTTP status when there is none: 404, or 405 when only the verb is wrong. */
  find(verb: string, path: string): FoundRoute | 404 | 405 {
    const segments = path.split('/').slice(1);
    const last = segments.pop();
    if (last === undefined) return 404;
    // What follows the last colon is a "custom verb". No route has one, but it may be empty.
    const colon = last.lastIndexOf(':');
    if (colon === 0 || (colon > 0 && colon < last.length - 1)) return 404;
    segments.push(colon > 0 ? last.slice(0, colon) : last);
    let status: 404 | 405 = 404;
    for (const pattern of this.#patterns) {
      const { method, route } = pattern;
      if (status === 405 && route.verb !== verb) continue;
      const parameters = match(pattern.segments, segments);
      if (parameters === undefined) continue;
      if (route.verb === verb) return { method, route, parameters };
      status = 405;
    }
    return status;
  }
}

function segmentOf(text: string): Segment {
  const [, field, rest] = /^\{([^=}]+)(=\*\*)?\}$/.exec(text) ?? [];
  return field === undefined ? { text } : { field, isRest: rest !== undefined };
}

function match(pattern: readonly Segment[], segments: readonly string[]): Map<string, string> | undefined {
  const parameters = new Map<string, string>();
  for (const [i, part] of pattern.entries()) {
    if ('isRest' in part && part.isRest) {
      if (segments.length < i) return undefined;
      return parameters.set(part.field, segments.slice(i).join('/'));
    }
    const segment = segments[i];
    if (segment === undefined) return undefined;
    if ('field' in part) parameters.set(part.field, segment);
    else if (part.text !== segment) return undefined;
  }
  return segments.length === pattern.length ? parameters : undefined;
}
