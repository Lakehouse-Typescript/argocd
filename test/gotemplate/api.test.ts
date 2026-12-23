import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgoError } from '../../src/errors.ts';
import {
  applicationSetFunctions,
  defineFunction,
  GoStruct,
  goInt,
  goInt64,
  goTime,
  notificationHelpers,
  parseTemplate,
  renderTemplate,
  sanitizeName,
  slugifyName,
  sprigFunctions,
  stringMap,
  stringSlice,
} from '../../src/gotemplate/index.ts';
import { parseYaml, stringifyYaml } from '../../src/yaml/index.ts';

function failure(run: () => unknown, code = 'TEMPLATE_FAILED'): string {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ArgoError, String(error));
    assert.equal(error.code, code);
    return error.message;
  }
  return assert.fail('no error');
}

test('a template is parsed once and executed many times', () => {
  const template = parseTemplate('greeting', 'Hello {{ .name | default "world" | title }}!');
  assert.equal(template.name, 'greeting');
  assert.equal(template.execute({ name: 'argo' }), 'Hello Argo!');
  assert.equal(template.execute({}), 'Hello World!');
  assert.equal(template.execute(null), 'Hello World!');
});

test('the data is not changed', () => {
  const data = { map: { a: 1 }, list: ['b', 'a'] };
  const copy = structuredClone(data);
  const text =
    '{{ $_ := set .map "b" 2 }}{{ $_ = unset .map "a" }}{{ .map }} {{ sortAlpha .list }} {{ .list }}';
  assert.equal(renderTemplate(text, data), 'map[b:2] [a b] [b a]');
  assert.deepEqual(data, copy);
});

test('JSON numbers are floats, literals and goInt are integers', () => {
  const data = { json: 1000000, int: goInt(1000000), long: goInt64(2n ** 63n - 1n) };
  assert.equal(
    renderTemplate('{{.json}} {{.int}} {{1000000}} {{.long}}', data),
    '1e+06 1000000 1000000 9223372036854775807',
  );
  assert.equal(renderTemplate('{{printf "%T %T %T" .json .int .long}}', data), 'float64 int int64');
  assert.match(
    failure(() => renderTemplate('{{eq .json 1000000}}', data)),
    /error calling eq: incompatible types for comparison: float64 and int$/,
  );
  assert.equal(renderTemplate('{{int .json}} {{add .long 1}}', data), '1000000 -9223372036854775808');
});

test('typed maps and lists', () => {
  const data = { labels: stringMap([['team', 'a']]), segments: stringSlice(['x', 'y']) };
  assert.equal(
    renderTemplate('{{.labels.team}}[{{.labels.none}}] {{.segments | join "/"}}', data),
    'a[<no value>] x/y',
  );
  assert.equal(renderTemplate('{{printf "%T %T" .labels .segments}}', data), 'map[string]string []string');
});

test('structs have fields that must exist', () => {
  const commit = new GoStruct('shared.CommitMetadata', [
    { name: 'Message', type: 'string', value: 'fix: a bug' },
    { name: 'Author', type: 'string', value: 'Someone' },
    { name: 'Date', type: 'time.Time', value: goTime(new Date('2024-02-29T13:14:15Z')) },
  ]);
  assert.equal(renderTemplate('{{.c.Message}} {{.c.Date.Year}}', { c: commit }), 'fix: a bug 2024');
  assert.match(
    failure(() => renderTemplate('{{.c.Nope}}', { c: commit })),
    /executing "template" at <\.c\.Nope>: can't evaluate field Nope in type interface \{\}$/,
  );
});

test('custom functions', () => {
  const functions = new Map([
    ...sprigFunctions(),
    [
      'shout',
      defineFunction('string, ...any -> string', (_, text, rest) => `${text}!${rest.length}`),
    ] as const,
    ['next', defineFunction('int -> int', (_, value) => value + 1n)] as const,
  ]);
  assert.equal(
    renderTemplate('{{"a" | upper}}{{shout "b"}}{{shout "c" 1 2}}{{next 41}}', {}, { functions }),
    'Ab!0c!242',
  );
  assert.match(
    failure(() => renderTemplate('{{next "a"}}', {}, { functions })),
    /^template: template:1:7: executing "template" at <"a">: expected integer; found "a"$/,
  );
});

test('the name appears in errors', () => {
  const message = failure(() => renderTemplate('{{ .a.b.c }}', { a: { b: 'x' } }, { name: 'base' }));
  assert.equal(
    message,
    'template: base:1:5: executing "base" at <.a.b.c>: can\'t evaluate field c in type interface {}',
  );
  assert.equal(
    failure(() => parseTemplate('base', '{{ nope }}')),
    'template: base:1: function "nope" not defined',
  );
});

test('missingkey options', () => {
  const render = (option: string): string => renderTemplate('[{{ .a }}]', {}, { options: [option] });
  assert.equal(render('missingkey=default'), '[<no value>]');
  assert.equal(render('missingkey=zero'), '[<no value>]');
  assert.match(
    failure(() => render('missingkey=error')),
    /<\.a>: map has no entry for key "a"$/,
  );
  assert.equal(
    failure(() => render('missingkey=maybe')),
    'unrecognized option: missingkey=maybe',
  );
});

test('delimiters', () => {
  const options = { leftDelimiter: '<%', rightDelimiter: '%>' };
  assert.equal(renderTemplate('{{ <% .a %> }}', { a: 'x' }, options), '{{ x }}');
});

test('definitions are listed', () => {
  const template = parseTemplate('main', '{{ define "a" }}x{{ end }}{{ block "b" . }}y{{ end }}');
  assert.deepEqual(template.definitions.toSorted(), ['a', 'b', 'main']);
});

test('invalid options', () => {
  assert.match(
    failure(() => parseTemplate('t', '', { timeZone: 'Mars/Olympus' }), 'INVALID_ARGUMENT'),
    /time zone/,
  );
  assert.match(
    failure(() => parseTemplate('t', '', { maxSteps: -1 }), 'INVALID_ARGUMENT'),
    /limits/,
  );
  assert.match(
    failure(() => parseTemplate('t', '', { maxOutputLength: Number.NaN }), 'INVALID_ARGUMENT'),
    /limits/,
  );
  assert.match(
    failure(() => goTime(new Date('x')), 'INVALID_ARGUMENT'),
    /invalid date/,
  );
  assert.match(
    failure(() => goTime(new Date(), 'Mars/Olympus'), 'INVALID_ARGUMENT'),
    /time zone/,
  );
});

test('functions that reach outside of the template do not exist', () => {
  const libraries = [sprigFunctions(), applicationSetFunctions({ parseYaml, stringifyYaml })];
  for (const functions of libraries) {
    for (const name of ['env', 'expandenv', 'getHostByName']) {
      assert.equal(functions.has(name), false);
      const message = failure(() => renderTemplate(`{{ ${name} "HOME" }}`, {}, { functions }));
      assert.equal(message, `template: template:1: function "${name}" not defined`);
    }
  }
});

test('changing a function map does not change the library', () => {
  (sprigFunctions() as Map<string, unknown>).clear();
  assert.ok(sprigFunctions().size > 200);
});

test('errors of the YAML reader are reported like in Go', () => {
  const functions = applicationSetFunctions({ parseYaml, stringifyYaml });
  assert.match(
    failure(() => renderTemplate('{{ fromYaml "a: b: c" }}', {}, { functions })),
    /at <fromYaml "a: b: c">: error calling fromYaml: error converting YAML to JSON: yaml: /,
  );
});

test('sanitizeName and slugifyName', () => {
  assert.equal(sanitizeName('My_App/Feature.1-'), 'my-app-feature.1');
  assert.equal(sanitizeName('a'.repeat(300)).length, 253);
  assert.equal(slugifyName('feat/a_really+long name.that is cut', 20), 'feat-a-really-long');
  assert.equal(slugifyName('feat/a_really+long name.that is cut', 20, false), 'feat-a-really-long-n');
  assert.equal(slugifyName('abc', -1, false), '');
});

test('notification helpers accept the functions of a repository', () => {
  const commit = new GoStruct('shared.CommitMetadata', [{ name: 'Message', type: 'string', value: 'hello' }]);
  const { repo } = notificationHelpers(
    new Map([
      ['GetCommitMetadata', defineFunction('string -> any', (_, sha) => (sha === 'abc' ? commit : null))],
    ]),
  );
  assert.equal(renderTemplate('{{ (call .repo.GetCommitMetadata "abc").Message }}', { repo }), 'hello');
  assert.equal(
    renderTemplate('{{ call .repo.RepoURLToHTTPS "git@github.com:argoproj/argo-cd.git" }}', { repo }),
    'https://github.com/argoproj/argo-cd.git',
  );
});
