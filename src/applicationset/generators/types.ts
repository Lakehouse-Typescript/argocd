/** What all generators have in common. */
import type { ApplicationSet, ApplicationSetGenerator, ApplicationSetTemplate } from '../../api/types.ts';
import { ArgoError, wrapError } from '../../errors.ts';
import { stringMap } from '../../gotemplate/index.ts';
import { setOwn } from '../../json/index.ts';
import type { Logger } from '../../log.ts';
import type { ObjectReader } from '../kubernetes.ts';
import type { Params } from '../params.ts';
import type { AppSetDatabase, KubernetesApi, RepoFiles } from '../ports.ts';
import { Renderer } from '../render.ts';
import type { ScmSettings } from '../scm/settings.ts';

/** What generators use to find out about clusters, repositories and so on. */
export interface GeneratorServices {
  readonly kube: KubernetesApi;
  readonly reader: ObjectReader;
  readonly database: AppSetDatabase;
  readonly repositories: RepoFiles;
  readonly scm: ScmSettings;
  /** The namespace of Argo CD, which has its projects, clusters and the configuration of plugins. */
  readonly namespace: string;
  /** Check out Git submodules. */
  readonly submoduleEnabled: boolean;
  /** Use globs in which `*` does not cross directories for the files of the Git generator. */
  readonly newGitFileGlobbing: boolean;
  readonly logger: Logger;
}

/** One run of the generators of an ApplicationSet. */
export interface GeneratorContext extends GeneratorServices {
  readonly appSet: ApplicationSet;
  readonly signal: AbortSignal | undefined;
}

/** The kinds of generators that do not combine others. */
export type SimpleKind = Exclude<keyof ApplicationSetGenerator, 'selector' | 'matrix' | 'merge'>;

/** A kind of generator. */
export interface GeneratorType<Spec> {
  /** The parameters of each Application. The caller may change them. */
  generate(spec: Spec, context: GeneratorContext): Promise<Params[]>;
  /** When to look for changes again if the generator does not say so, in milliseconds; 0 for never. */
  requeueAfterMs(defaultMs: number): number;
}

/** What every generator can have, apart from what it needs itself. */
export interface CommonSpec {
  template?: ApplicationSetTemplate;
  requeueAfterSeconds?: number;
}

/** Interval of generators that ask an SCM provider or a plugin. */
export const SLOW_REQUEUE_MS = 30 * 60_000;

/** The error of a generator without content. */
export const emptyGenerator = (): ArgoError => new ArgoError('INVALID_ARGUMENT', 'ApplicationSet is empty');

/**
 * Adds the `values` of a generator to its parameters. They can use the other parameters, but not each other, so that
 * a few values cannot expand to an endless text.
 */
export function addValues(
  params: Params,
  values: Record<string, string> | undefined,
  { appSet }: Pick<GeneratorContext, 'appSet'>,
): Params {
  const entries = Object.entries(values ?? {});
  if (entries.length === 0) return params;
  const renderer = new Renderer(params, appSet.spec);
  const rendered = entries.map(([key, value]): [string, string] => {
    try {
      return [key, renderer.text(value)];
    } catch (error) {
      throw wrapError(
        'failed to replace templated string: failed to replace templated string with rendered values',
        error,
      );
    }
  });
  if (appSet.spec.goTemplate) params['values'] = stringMap(rendered);
  else for (const [key, value] of rendered) setOwn(params, `values.${key}`, value);
  return params;
}
