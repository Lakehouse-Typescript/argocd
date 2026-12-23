/** `applicationset.ApplicationSetService`: application sets, and the applications that they would create. */
import type {
  ApplicationSet,
  ApplicationSetList,
  ApplicationSetTree,
  ApplicationSetWatchEvent,
} from '../../api/types.ts';
import { DEFAULT_PROJECT } from '../../application/index.ts';
import {
  type GeneratorServices,
  previewApplications,
  previewStatus,
  projectOfApplicationSet,
} from '../../applicationset/index.ts';
import { hasReason } from '../../cluster/api-error.ts';
import type { ResourceType } from '../../cluster/client.ts';
import { isArgoError } from '../../errors.ts';
import { quote } from '../../gotemplate/strconv.ts';
import { compareStrings, equalJson } from '../../json/index.ts';
import { annotationsOf, type KubernetesObject, labelsOf } from '../../kube/types.ts';
import {
  type EventReason,
  filterAppSetsByProjects,
  isNamespaceEnabled,
  namespaceNotPermittedError,
  rbacName,
} from '../../project/index.ts';
import type { ApplicationSetService, messages, ServerCall, ServerExtra } from '../../rpc/index.ts';
import { causeText, StatusError } from '../../settings/index.ts';
import { Broadcaster, versionOf } from '../application/broadcaster.ts';
import { asGoWrites, invalid, step, type User } from '../application/context.ts';
import { nameOfUser } from '../application/finder.ts';
import { selectorFrom } from '../application/list.ts';
import { eventsOf } from '../application/resources.ts';
import type { ServerContext } from '../context.ts';
import { isSameSpec } from '../spec-difference.ts';

/** The parts of the server that the service works with. */
export type ApplicationSetContext = Pick<
  ServerContext,
  | 'access'
  | 'applicationNamespaces'
  | 'applicationSets'
  | 'audit'
  | 'kube'
  | 'logger'
  | 'namespace'
  | 'projectLocks'
>;

/** Options of {@link ApplicationSetServer}. */
export interface ApplicationSetServerOptions {
  /** What generators work with, from `generatorServices` of `src/applicationset`. */
  readonly generators: GeneratorServices;
  /** How many events may wait for a client that watches application sets; 1000 by default. */
  readonly watchBufferSize?: number | undefined;
}

const typeOf = (name: string): ResourceType => ({
  group: 'argoproj.io',
  version: 'v1alpha1',
  name,
  namespaced: true,
});
const APPLICATION_SETS = typeOf('applicationsets');
const PROJECTS = typeOf('appprojects');

const NOTHING_GIVEN = 'error creating ApplicationSets: ApplicationSets is nil in request';

/** Implements the service. It has to be closed. */
export class ApplicationSetServer implements ApplicationSetService<ServerExtra>, Disposable {
  readonly #context: ApplicationSetContext;
  readonly #generators: GeneratorServices;
  readonly #changes: Broadcaster<ApplicationSet>;

  constructor(context: ApplicationSetContext, { generators, watchBufferSize }: ApplicationSetServerOptions) {
    const { applicationSets, logger } = context;
    this.#context = context;
    this.#generators = generators;
    this.#changes = new Broadcaster(applicationSets, { bufferSize: watchBufferSize, logger });
  }

  /** Stops following the application sets. */
  close(): void {
    this.#changes.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  async get(
    { name = '', appsetNamespace = '' }: messages.ApplicationSetGetQuery,
    call: ServerCall,
  ): Promise<ApplicationSet> {
    const namespace = this.#enabled(appsetNamespace);
    const found = this.#context.applicationSets.get(`${namespace}/${name}`);
    if (found === undefined) {
      const problem = `error getting ApplicationSet: applicationset.argoproj.io ${quote(name)} not found`;
      throw new StatusError('NotFound', problem);
    }
    this.#require(call, 'get', found);
    return found;
  }

  async list(query: messages.ApplicationSetListQuery, call: ServerCall): Promise<ApplicationSetList> {
    const { projects = [], appsetNamespace = '' } = query;
    const selector = selectorFrom(query.selector ?? '', 'error parsing the selector');
    const found = [...this.#context.applicationSets.values()].filter(
      (set) =>
        (appsetNamespace === '' || set.metadata.namespace === appsetNamespace) &&
        selector.matches(labelsOf(set)) &&
        this.#isVisible(set, call),
    );
    const items = [...filterAppSetsByProjects(found, projects)].sort(
      ({ metadata: a }, { metadata: b }) =>
        compareStrings(a.name ?? '', b.name ?? '') || compareStrings(a.namespace ?? '', b.namespace ?? ''),
    );
    return { metadata: { resourceVersion: this.#changes.resourceVersion }, items };
  }

  /** Yields the changes that the user may see. An application set that is named in the query comes before them. */
  async *watch(
    query: messages.ApplicationSetWatchQuery,
    call: ServerCall,
  ): AsyncGenerator<ApplicationSetWatchEvent, void, undefined> {
    const { name = '', appSetNamespace = '', projects = [], resourceVersion } = query;
    const selector = selectorFrom(query.selector ?? '', 'error parsing labels with selectors');
    const minVersion = versionOf(resourceVersion);
    const isWanted = (set: ApplicationSet, isDeleted: boolean): boolean =>
      // A deleted object has the version of its last change, which may be long ago.
      (isDeleted || versionOf(set.metadata.resourceVersion) >= minVersion) &&
      (projects.length === 0 || projects.includes(set.spec.template.spec.project ?? '')) &&
      (name === '' || set.metadata.name === name) &&
      (appSetNamespace === '' || set.metadata.namespace === appSetNamespace) &&
      selector.matches(labelsOf(set)) &&
      this.#isVisible(set, call);

    // Nothing can happen between the subscription and the list, as both are in the same turn.
    const subscription = this.#changes.subscribe();
    try {
      const known = name === '' ? [] : [...this.#context.applicationSets.values()];
      known.sort((a, b) => compareStrings(a.metadata.namespace ?? '', b.metadata.namespace ?? ''));
      for (const applicationSet of known)
        if (isWanted(applicationSet, false)) yield { type: 'ADDED', applicationSet };
      for await (const { type, object } of subscription.events(call.signal))
        if (isWanted(object, type === 'DELETED')) yield { type, applicationSet: object };
    } finally {
      subscription.close();
    }
  }

  /** Creates an application set. A dry run only returns it, together with the applications that it would create. */
  async create(
    { applicationset: wanted, upsert = false, dryRun = false }: messages.ApplicationSetCreateRequest,
    call: ServerCall,
  ): Promise<ApplicationSet> {
    if (!wanted) throw invalid(NOTHING_GIVEN);
    const project = await this.#projectOf(wanted);
    const namespace = this.#enabled(wanted.metadata.namespace);
    await this.#requireCreation(wanted, project, call);
    const { signal } = call;
    if (dryRun) return previewStatus(wanted, { services: this.#generators, signal });
    return this.#context.projectLocks.shared(project, async () => {
      const { kube } = this.#context;
      let created: ApplicationSet;
      try {
        created = asApplicationSet(
          await kube.create(APPLICATION_SETS, written(wanted), { namespace, signal }),
        );
      } catch (error) {
        if (hasReason(error, 'AlreadyExists')) return this.#replace(namespace, wanted, upsert, call);
        return step('error creating ApplicationSet', () => Promise.reject(error));
      }
      await this.#record(created, 'ResourceCreated', 'created ApplicationSet', call);
      await this.#changes.untilKnown(created, signal);
      return created;
    });
  }

  /** Creating the same application set again is no error. */
  async #replace(
    namespace: string,
    wanted: ApplicationSet,
    upsert: boolean,
    call: ServerCall,
  ): Promise<ApplicationSet> {
    let existing: ApplicationSet;
    try {
      existing = await this.#stored(namespace, wanted.metadata.name ?? '', call);
    } catch (error) {
      const message = `unable to check existing ApplicationSet details: ${causeText(error)}`;
      throw new StatusError('Internal', message, { cause: error });
    }
    if (isSameApplicationSet(existing, wanted)) return existing;
    if (!upsert) {
      const message = 'existing ApplicationSet spec is different, use upsert flag to force update';
      throw new StatusError('InvalidArgument', message);
    }
    this.#require(call, 'update', wanted);
    return step('error updating ApplicationSets', () => this.#update(existing, wanted, call));
  }

  async #update(existing: ApplicationSet, wanted: ApplicationSet, call: ServerCall): Promise<ApplicationSet> {
    if (existing.spec.template.spec.project !== wanted.spec.template.spec.project) {
      this.#require(call, 'create', wanted);
      this.#require(call, 'update', existing);
    }
    const { namespace = '', name = '' } = existing.metadata;
    let current = existing;
    for (let attempt = 0; attempt < 10; attempt++) {
      const { finalizers: _, ...metadata } = current.metadata;
      const changed: ApplicationSet = {
        ...current,
        metadata: {
          ...metadata,
          labels: { ...labelsOf(current), ...labelsOf(wanted) },
          annotations: { ...annotationsOf(current), ...annotationsOf(wanted) },
          ...(wanted.metadata.finalizers && { finalizers: wanted.metadata.finalizers }),
        },
        spec: wanted.spec,
      };
      try {
        const options = { namespace, signal: call.signal };
        const updated = asApplicationSet(
          await this.#context.kube.update(APPLICATION_SETS, written(changed), options),
        );
        await this.#record(changed, 'ResourceUpdated', 'updated ApplicationSets spec', call);
        await this.#changes.untilKnown(updated, call.signal);
        return updated;
      } catch (error) {
        if (!isArgoError(error, 'CONFLICT')) throw error;
      }
      current = await step('error getting ApplicationSets', () => this.#stored(namespace, name, call));
    }
    throw new StatusError('Internal', 'Failed to update ApplicationSets. Too many conflicts');
  }

  async delete(
    { name = '', appsetNamespace }: messages.ApplicationSetDeleteRequest,
    call: ServerCall,
  ): Promise<messages.ApplicationSetResponse> {
    const namespace = this.#enabled(appsetNamespace);
    const found = await step('error getting ApplicationSets', () => this.#stored(namespace, name, call));
    this.#require(call, 'delete', found);
    const { kube, projectLocks } = this.#context;
    await projectLocks.shared(found.spec.template.spec.project ?? '', () =>
      step('error deleting ApplicationSets', () =>
        kube.delete(APPLICATION_SETS, name, { namespace, signal: call.signal }),
      ),
    );
    await this.#record(found, 'ResourceDeleted', 'deleted ApplicationSets', call);
    return {};
  }

  /** The applications that an application set would create. */
  async generate(
    { applicationSet }: messages.ApplicationSetGenerateRequest,
    call: ServerCall,
  ): Promise<messages.ApplicationSetGenerateResponse> {
    if (!applicationSet) throw invalid(NOTHING_GIVEN);
    this.#enabled(applicationSet.metadata.namespace);
    await this.#requireCreation(applicationSet, await this.#projectOf(applicationSet), call);
    const options = { services: this.#generators, signal: call.signal };
    return { applications: await previewApplications(applicationSet, options) };
  }

  /** The applications of an application set, as its status lists them. */
  async resourceTree(query: messages.ApplicationSetTreeQuery, call: ServerCall): Promise<ApplicationSetTree> {
    const { metadata, status } = await this.get(query, call);
    const { name = '', namespace = '', uid = '' } = metadata;
    const parent = {
      group: 'argoproj.io',
      version: 'v1alpha1',
      kind: 'ApplicationSet',
      namespace,
      name,
      uid,
    };
    const nodes = (status?.resources ?? []).map((resource) => ({
      ...(resource.health && { health: resource.health }),
      group: resource.group ?? '',
      version: resource.version ?? '',
      kind: resource.kind ?? '',
      namespace,
      name: resource.name ?? '',
      parentRefs: [parent],
    }));
    const keyOf = (node: (typeof nodes)[number]): string => `${node.group}/${node.kind}/${node.name}`;
    return { nodes: nodes.sort((a, b) => compareStrings(keyOf(a), keyOf(b))) };
  }

  async listResourceEvents(
    query: messages.ApplicationSetGetQuery,
    call: ServerCall,
  ): Promise<messages.EventList> {
    const { name = '', namespace = '', uid = '' } = (await this.get(query, call)).metadata;
    return eventsOf(this.#context.kube, { name, uid, namespace }, call.signal);
  }

  /** The given namespace, or that of Argo CD. Throws when nobody may have application sets in it. */
  #enabled(given: string | undefined): string {
    const { namespace: own, applicationNamespaces } = this.#context;
    const namespace = given || own;
    if (isNamespaceEnabled(namespace, own, applicationNamespaces)) return namespace;
    throw namespaceNotPermittedError(namespace);
  }

  async #stored(namespace: string, name: string, { signal }: User): Promise<ApplicationSet> {
    return asApplicationSet(await this.#context.kube.get(APPLICATION_SETS, name, { namespace, signal }));
  }

  /** The object of the access policies about an application set. */
  #objectOf({ metadata: { name = '', namespace = '' }, spec }: ApplicationSet): string {
    const project = spec.template.spec.project || DEFAULT_PROJECT;
    return rbacName(this.#context.namespace, project, namespace, name);
  }

  #require(call: ServerCall, action: string, set: ApplicationSet): void {
    this.#context.access.require(call, 'applicationsets', action, this.#objectOf(set));
  }

  #isVisible(set: ApplicationSet, call: ServerCall): boolean {
    const { access, namespace: own, applicationNamespaces } = this.#context;
    return (
      isNamespaceEnabled(set.metadata.namespace ?? '', own, applicationNamespaces) &&
      access.allows(call, 'applicationsets', 'get', this.#objectOf(set))
    );
  }

  /** Checks the generators and returns the project of the applications. */
  #projectOf(set: ApplicationSet): Promise<string> {
    return step('error validating ApplicationSets', () => projectOfApplicationSet(set, this.#context.logger));
  }

  /** Checks that the user may create an application set and that its project exists. */
  #requireCreation(set: ApplicationSet, project: string, call: ServerCall): Promise<void> {
    const { kube, namespace } = this.#context;
    const { name = '' } = set.metadata;
    return step(`error checking create permissions for ApplicationSets ${name} `, async () => {
      this.#require(call, 'create', set);
      try {
        await kube.get(PROJECTS, project, { namespace, signal: call.signal });
      } catch (error) {
        const missing = `ApplicationSet references project ${project} which does not exist`;
        if (isArgoError(error, 'NOT_FOUND')) throw new StatusError('InvalidArgument', missing);
        await step(`error getting ApplicationSet's project ${quote(project)}`, () => Promise.reject(error));
      }
    });
  }

  async #record(set: ApplicationSet, reason: EventReason, action: string, call: ServerCall): Promise<void> {
    const user = nameOfUser(call);
    await this.#context.audit.logAppSetEvent(set, {
      type: 'Normal',
      reason,
      message: `${user} ${action}`,
      user,
    });
  }
}

/** Fields that the definition does not have are left out, and those that it requires are there. */
const written = (set: ApplicationSet): KubernetesObject => ({
  ...asGoWrites('v1alpha1.ApplicationSet', set),
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'ApplicationSet',
});

// The definition has a schema, so the API server has checked the types already.
const asApplicationSet = (object: KubernetesObject): ApplicationSet =>
  object as Partial<ApplicationSet> as ApplicationSet;

const isSameApplicationSet = (a: ApplicationSet, b: ApplicationSet): boolean =>
  isSameSpec('v1alpha1.ApplicationSetSpec', a.spec, b.spec) &&
  equalJson(labelsOf(a), labelsOf(b)) &&
  equalJson(annotationsOf(a), annotationsOf(b)) &&
  equalJson(a.metadata.finalizers ?? [], b.metadata.finalizers ?? []);
