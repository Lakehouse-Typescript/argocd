/**
 * What an API server says about strategic merge patches.
 *
 * The kinds of Kubernetes itself are known without asking, see `kube/typed.ts`. The server is asked about the others
 * (custom definitions, API services, extension API servers), and about fields that came with a newer Kubernetes.
 */
import { compareStrings, getArray, getObject, getString, isObject, own } from '../json/index.ts';
import type { FieldSchema, StructSchema } from '../kube/typed.ts';
import type { GroupVersionKind } from '../kube/types.ts';
import type { KubeClient } from './client.ts';

/** How long an answer is remembered. It changes when the cluster gets a new version. */
const MAX_AGE = 10 * 60_000;
const KIND = 'x-kubernetes-group-version-kind';

/** For fields that may have anything below them. */
const ANYTHING: StructSchema = { name: '', fields: new Map(), isOpen: true };

/** The structs of one group and version by kind, for the kinds with strategic merge patches. */
type Structs = ReadonlyMap<string, StructSchema>;

/** Asks one API server how it merges lists. */
export class PatchSchemas {
  readonly #client: KubeClient;
  readonly #documents = new Map<string, { structs: Promise<Structs>; until: number }>();

  constructor(client: KubeClient) {
    this.#client = client;
  }

  /**
   * The schema for strategic merge patches of a kind. It is `undefined` when the server does not take such patches or
   * does not tell, as for all custom resources.
   */
  async structOf(
    { group, version, kind }: GroupVersionKind,
    signal?: AbortSignal,
  ): Promise<StructSchema | undefined> {
    const path = group === '' ? `/openapi/v3/api/${version}` : `/openapi/v3/apis/${group}/${version}`;
    let document = this.#documents.get(path);
    if (!document || document.until < Date.now()) {
      const structs = this.#client
        .requestJson({ path, signal })
        .then((answer) => structsOf(answer, group, version));
      document = { structs, until: Date.now() + MAX_AGE };
      this.#documents.set(path, document);
    }
    try {
      return (await document.structs).get(kind);
    } catch {
      if (this.#documents.get(path) === document) this.#documents.delete(path);
      signal?.throwIfAborted();
      return undefined;
    }
  }
}

function structsOf(document: unknown, group: string, version: string): Structs {
  const isOurs = (gvk: unknown): boolean =>
    getString(gvk, 'group') === group && getString(gvk, 'version') === version;
  const kinds = new Set<string>();
  for (const path of Object.values(getObject(document, 'paths') ?? {})) {
    const patch = getObject(path, 'patch');
    const gvk = own(patch, KIND);
    if (isOurs(gvk) && getObject(patch, 'requestBody', 'content', 'application/strategic-merge-patch+json'))
      kinds.add(getString(gvk, 'kind'));
  }
  const schemas = getObject(document, 'components', 'schemas') ?? {};
  const structs = new Map<string, StructSchema>();
  if (kinds.size === 0) return structs;
  const reader = new Reader(schemas);
  for (const name of Object.keys(schemas).sort(compareStrings))
    for (const gvk of getArray(schemas[name], KIND)) {
      const kind = getString(gvk, 'kind');
      if (isOurs(gvk) && kinds.has(kind) && !structs.has(kind)) structs.set(kind, reader.named(name));
    }
  return structs;
}

/** Turns the schemas of a document into structs, each when it is needed: they refer to themselves. */
class Reader {
  readonly #schemas: Record<string, unknown>;
  readonly #structs = new Map<string, StructSchema>();

  constructor(schemas: Record<string, unknown>) {
    this.#schemas = schemas;
  }

  named(name: string): StructSchema {
    let struct = this.#structs.get(name);
    if (!struct) {
      struct = this.#structOf(own(this.#schemas, name), name.slice(name.lastIndexOf('.') + 1));
      this.#structs.set(name, struct);
    }
    return struct;
  }

  #structOf(schema: unknown, name: string): StructSchema {
    const properties = getObject(schema, 'properties');
    if (!properties) return ANYTHING;
    const fields = Object.entries(properties).map(([key, field]) => [key, this.#field(key, field)] as const);
    return { name, fields: new Map(fields) };
  }

  #field(name: string, schema: unknown): FieldSchema {
    const strategy = getString(schema, 'x-kubernetes-patch-strategy');
    const element = (): StructSchema => this.#element(schema, name);
    return {
      name,
      type: 'r',
      omitEmpty: true,
      omitZero: false,
      patchStrategies: strategy === '' ? [] : strategy.split(','),
      mergeKey: getString(schema, 'x-kubernetes-patch-merge-key'),
      get struct() {
        return element();
      },
    };
  }

  /** The struct below a field, looking through lists, maps and references. */
  #element(schema: unknown, name: string): StructSchema {
    if (!isObject(schema)) return ANYTHING;
    const reference = getString(schema, '$ref') || getString(getArray(schema, 'allOf')[0], '$ref');
    if (reference !== '') return this.named(reference.slice(reference.lastIndexOf('/') + 1));
    const inner = own(schema, 'items') ?? own(schema, 'additionalProperties');
    return isObject(inner) ? this.#element(inner, name) : this.#structOf(schema, name);
  }
}
