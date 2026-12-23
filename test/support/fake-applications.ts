/** An API server for applications and projects that lives in memory and fails when told to. */
import type { Application, AppProject } from '../../src/api/types.ts';
import type { ApplicationClient } from '../../src/application/client.ts';
import { storeKey } from '../../src/application/store.ts';
import { KubernetesApiError } from '../../src/cluster/api-error.ts';
import { errorMessage } from '../../src/errors.ts';
import { cloneJson, isObject } from '../../src/json/index.ts';
import { applyJsonPatch, applyMergePatch, type JsonPatchOperation } from '../../src/json/patch.ts';

const FAILURES: Readonly<Record<number, [reason: string, message: string]>> = {
  404: ['NotFound', 'the server could not find the requested resource'],
  409: ['Conflict', 'the server reported a conflict'],
  413: ['Unknown', 'the server responded with the status code 413 but did not return more information'],
  422: ['Invalid', 'the server rejected our request due to an error in our request'],
  500: ['InternalError', 'an error on the server ("failure 500") has prevented the request from succeeding'],
};

const failure = (code: number, verb: string): KubernetesApiError => {
  const [reason, message] = FAILURES[code] ?? ['Unknown', ''];
  return new KubernetesApiError(`${message} (${verb} applications)`, code, reason);
};

/** The API server stores no fields that are null. */
export function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => (item === null ? [] : [[key, withoutNulls(item)]])),
  );
}

export class FakeApplications implements ApplicationClient {
  readonly applications = new Map<string, Application>();
  readonly projects = new Map<string, AppProject>();
  /** The verb whose next requests get these status codes; 200 lets one pass. */
  failing: { verb: string; codes: number[] } = { verb: '', codes: [] };

  /** How often each verb was used. */
  readonly requests = { get: 0, update: 0, patch: 0 };

  #enter(verb: 'get' | 'update' | 'patch'): void {
    this.requests[verb]++;
    const { failing } = this;
    if (failing.verb !== verb) return;
    const code = failing.codes.shift() ?? 200;
    if (code !== 200) throw failure(code, verb);
  }

  #find(key: string): Application {
    const application = this.applications.get(key);
    if (!application)
      throw new KubernetesApiError(
        `applications.argoproj.io "${key.split('/')[1]}" not found`,
        404,
        'NotFound',
      );
    return application;
  }

  async get(namespace: string, name: string): Promise<Application> {
    this.#enter('get');
    return cloneJson(this.#find(`${namespace}/${name}`));
  }

  async update(application: Application): Promise<Application> {
    this.#enter('update');
    this.#find(storeKey(application));
    const next = withoutNulls(cloneJson(application)) as Application;
    this.applications.set(storeKey(application), next);
    return cloneJson(next);
  }

  async patch(namespace: string, name: string, type: 'json' | 'merge', patch: unknown): Promise<Application> {
    this.#enter('patch');
    return this.write(`${namespace}/${name}`, type, patch);
  }

  /** Changes an application without failures. */
  write(key: string, type: 'json' | 'merge', patch: unknown): Application {
    const current = cloneJson(this.#find(key));
    let next: unknown;
    try {
      next =
        type === 'json'
          ? applyJsonPatch(current, cloneJson(patch) as JsonPatchOperation[])
          : applyMergePatch(current, cloneJson(patch));
    } catch (error) {
      throw new KubernetesApiError(errorMessage(error), 422, 'Invalid');
    }
    const application = withoutNulls(next) as Application;
    this.applications.set(key, application);
    return cloneJson(application);
  }

  async patchProject(name: string, patch: unknown): Promise<AppProject> {
    const project = this.projects.get(name);
    if (!project) throw failure(404, 'patch');
    const next = applyMergePatch(cloneJson(project), patch) as AppProject;
    this.projects.set(name, next);
    return next;
  }
}
