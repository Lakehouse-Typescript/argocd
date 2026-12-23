/**
 * Go templates: the language of `text/template` as of Go 1.27 with the functions of Sprig v3.3.0.
 *
 * ```ts
 * renderTemplate('{{ .name | upper }}', { name: 'demo' }); // 'DEMO'
 * ```
 *
 * Output and error messages are the ones of Go. Every execution has a budget, so a template from an untrusted
 * source ends in an error instead of blocking the process.
 */

export {
  applicationSetFunctions,
  type NotificationHelpers,
  notificationFunctions,
  notificationHelpers,
  sanitizeName,
  slugifyName,
  type YamlCodec,
} from './argocd.ts';
export { type CallContext, DEFAULT_LIMITS, type Limits } from './context.ts';
export { defineFunction, type FunctionMap } from './functions.ts';
export {
  parseTemplate,
  type RenderOptions,
  renderTemplate,
  sprigFunctions,
  Template,
  type TemplateOptions,
} from './template.ts';
export { GoTime, goTime } from './time.ts';
export {
  type GoField,
  GoFunction,
  GoInt,
  GoMap,
  GoNil,
  GoSlice,
  GoStruct,
  goInt,
  goInt64,
  stringMap,
  stringSlice,
  toGoValue,
  type Value,
} from './values.ts';
