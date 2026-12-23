/** Links that administrators add to applications, their resources and projects, from `*.links` of `argocd-cm`. */
import type { Application, AppProject, Cluster } from '../api/types.ts';
import { errorMessage } from '../errors.ts';
import { compileExpr } from '../expr/index.ts';
import { goInt64, parseTemplate, type Template } from '../gotemplate/index.ts';
import { isObject, type JsonObject, parseJson, withoutEmpty } from '../json/index.ts';
import { annotationOf, type KubernetesObject } from '../kube/types.ts';
import { MANAGED_BY_URL_ANNOTATION } from '../project/validate-application.ts';
import { type messages, messageType, toJson } from '../rpc/index.ts';
import type { DeepLink } from '../settings/manager.ts';
import { validateExternalUrl } from '../settings/urls.ts';

/** The objects that conditions and templates of links can use. */
export interface LinkSubjects {
  readonly resource?: KubernetesObject | undefined;
  readonly application?: Application | undefined;
  readonly cluster?: Cluster | undefined;
  readonly project?: AppProject | undefined;
  /** Address of the Argo CD that manages the application, unless an annotation of the application names one. */
  readonly managedByUrl?: string | undefined;
}

/** Links that could be made, and what is wrong with the others. */
export interface EvaluatedLinks {
  readonly response: messages.LinksResponse;
  readonly errors: string[];
}

/**
 * Makes the links whose conditions are true.
 *
 * @param name The object that the links are for, as error messages call it.
 */
export function evaluateDeepLinks(
  links: readonly DeepLink[],
  name: string,
  subjects: LinkSubjects,
): EvaluatedLinks {
  const names = namesFor(subjects);
  const values = Object.fromEntries(Object.entries(names).map(([key, value]) => [key, withIntegers(value)]));
  const items: messages.LinkInfo[] = [];
  const errors: string[] = [];
  for (const { url, condition, ...link } of links) {
    if (condition !== undefined) {
      let result: unknown;
      try {
        result = compileExpr(condition, { optimize: false }).evaluate(names);
      } catch (error) {
        errors.push(
          `failed to evaluate link condition '${condition}' with resource ${name}, error=${errorMessage(error)}`,
        );
        continue;
      }
      if (typeof result !== 'boolean')
        errors.push(`link condition '${condition}' evaluated to non-boolean value for resource ${name}`);
      if (result !== true) continue;
    }
    let template: Template;
    try {
      template = parseTemplate('deep-link', url);
    } catch (error) {
      errors.push(`failed to parse link template '${url}', error=${errorMessage(error)}`);
      continue;
    }
    try {
      items.push({ ...link, url: template.execute(values) });
    } catch (error) {
      errors.push(
        `failed to evaluate link template '${url}' with resource ${name}, error=${errorMessage(error)}`,
      );
    }
  }
  return { response: { items }, errors };
}

function namesFor({ resource, application, cluster, project, managedByUrl = '' }: LinkSubjects): JsonObject {
  const app = application && asGoWrites('v1alpha1.Application', application);
  const annotation = annotationOf(application, MANAGED_BY_URL_ANNOTATION);
  const managedByURL = isExternalUrl(annotation) ? annotation : managedByUrl || undefined;
  return {
    ...(resource && { resource }),
    ...(app !== undefined && { application: app, app }),
    ...(managedByURL !== undefined && { managedByURL }),
    ...(cluster && { cluster: publicPart(cluster) }),
    ...(project && { project: asGoWrites('v1alpha1.AppProject', project) }),
  };
}

/** The object with the empty fields that Go writes: templates may look at them. */
const asGoWrites = (type: string, object: object): unknown => parseJson(toJson(messageType(type), object));

function isExternalUrl(url: string | undefined): boolean {
  if (url === undefined) return false;
  try {
    validateExternalUrl(url);
    return true;
  } catch {
    return false;
  }
}

/** What links may know about a cluster: nothing secret. */
function publicPart({ server, name, namespaces, shard, project, labels, annotations }: Cluster): JsonObject {
  return {
    server,
    name,
    ...withoutEmpty({ namespaces, project }),
    ...(shard !== undefined && { shard }),
    ...(labels && { labels }),
    ...(annotations && { annotations }),
  };
}

/** Whole numbers of Kubernetes objects are integers in Go, which templates print in another way than floats. */
function withIntegers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withIntegers);
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withIntegers(item)]));
  return typeof value === 'number' && Number.isInteger(value) ? goInt64(value) : value;
}
