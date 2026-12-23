/** The functions for templates that only change texts, for code that is no template. */
import { notificationHelpers, parseTemplate } from '../gotemplate/index.ts';

const { repo, strings } = notificationHelpers();

/** A function of templates, called through one, as it needs the budget that a template has. */
function templateFunction(name: string, parameters: readonly string[]): (...texts: string[]) => string {
  const call = `{{ call .${name} ${parameters.map((parameter) => `.${parameter}`).join(' ')} }}`;
  const template = parseTemplate(name, call);
  return (...texts) =>
    template.execute({ repo, strings, ...Object.fromEntries(parameters.map((key, i) => [key, texts[i]])) });
}

/** The HTTPS address of a repository from its URL in any notation. */
export const repositoryToHttps = templateFunction('repo.RepoURLToHTTPS', ['url']);
/** Owner and name of a repository from its URL in any notation, separated by `/`. */
export const repositoryName = templateFunction('repo.FullNameByRepoURL', ['url']);
/** Go's `url.QueryEscape` */
export const queryEscape = templateFunction('repo.QueryEscape', ['text']);
/** Go's `strings.ReplaceAll` */
export const replaceAll = templateFunction('strings.ReplaceAll', ['text', 'from', 'to']);
/** Go's `strings.ToUpper` */
export const toUpper = templateFunction('strings.ToUpper', ['text']);
/** Go's `strings.ToLower` */
export const toLower = templateFunction('strings.ToLower', ['text']);
