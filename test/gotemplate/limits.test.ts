import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgoError } from '../../src/errors.ts';
import {
  applicationSetFunctions,
  parseTemplate,
  type RenderOptions,
  renderTemplate,
} from '../../src/gotemplate/index.ts';
import { parseYaml, stringifyYaml } from '../../src/yaml/index.ts';

/** Runs a template that must fail, and fail soon. */
function failure(text: string, data: unknown = {}, options: RenderOptions = {}): string {
  const start = performance.now();
  try {
    renderTemplate(text, data, options);
  } catch (error) {
    assert.ok(error instanceof ArgoError, String(error));
    assert.equal(error.code, 'TEMPLATE_FAILED');
    assert.ok(performance.now() - start < 5000, `${text.slice(0, 80)} took too long`);
    return error.message;
  }
  return assert.fail(`no error: ${text.slice(0, 80)}`);
}

const LIMIT = /exceeded its budget of \d+ steps|produced more than \d+ characters/;

test('endless and exploding templates end in an error', () => {
  const hostile = [
    '{{ range until 1000000000 }}{{ end }}',
    '{{ range 1000000000 }}x{{ end }}',
    '{{ range untilStep 0 1000000000 1 }}{{ end }}',
    '{{ seq 1000000000 }}',
    '{{ range 1000 }}{{ range 1000 }}{{ range 1000 }}{{ end }}{{ end }}{{ end }}',
    '{{ repeat 1000000000 "x" }}',
    '{{ repeat 9000 (repeat 9000 (repeat 9000 "x")) }}',
    '{{ $s := "xxxxxxxx" }}{{ range 100 }}{{ $s = print $s $s }}{{ end }}',
    '{{ $s := "xxxxxxxx" }}{{ range 100 }}{{ $s = replace "x" $s $s }}{{ end }}',
    '{{ $s := "xx" }}{{ range 100 }}{{ $s = regexReplaceAll "x" $s "$0$0$0$0" }}{{ end }}',
    '{{ $l := list 1 2 }}{{ range 100 }}{{ $l = concat $l $l }}{{ end }}',
    '{{ $l := list 1 2 }}{{ range 100 }}{{ $l = list $l $l }}{{ end }}{{ $l }}',
    '{{ $l := list 1 2 }}{{ range 100 }}{{ $l = list $l $l }}{{ end }}{{ toJson $l }}',
    '{{ $l := list 1 2 }}{{ range 100 }}{{ $l = list $l $l }}{{ end }}{{ deepCopy $l }}',
    '{{ $l := list 1 2 }}{{ range 100 }}{{ $l = list $l $l }}{{ end }}{{ deepEqual $l (deepCopy $l) }}',
    '{{ indent 1000000000 "x" }}',
    '{{ indent 100000 (repeat 10000 "\\n") }}',
    '{{ printf "%1000000d%1000000d%1000000d%1000000d%1000000d%1000000d%1000000d%1000000d%1000000d" 1 1 1 1 1 1 1 1 1 }}',
    '{{ randAlphaNum 1000000000 }}',
    '{{ randBytes 1000000000 }}',
    '{{ $l := until 5000 }}{{ range 5000 }}{{ $_ := uniq $l }}{{ end }}',
    '{{ wrapWith 1 (repeat 100000 "y") (repeat 100000 "x") }}',
    '{{ $s := repeat 100000 "a" }}{{ range 100000 }}{{ $_ := regexFind "(a*)*b" $s }}{{ end }}',
  ];
  for (const text of hostile) assert.match(failure(text), LIMIT, text);
});

test('long arguments cost more', () => {
  const calls = [
    'sha256sum $s',
    'snakecase $s',
    'wrapWith 3 "x" $s',
    'b32enc $s',
    'len $s',
    'eq $s (print $s)',
    'regexMatch "b" $s',
    'regexMatch (repeat 90 "(a{1,30}){1,30}") "a"',
    'semverCompare (repeat 1000 ">=1 ") "2"',
  ];
  for (const call of calls) {
    const text = `{{ $s := repeat 500000 "a" }}{{ range 100000 }}{{ $_ := ${call} }}{{ end }}`;
    assert.match(failure(text, {}, { maxSteps: 300_000 }), LIMIT, call);
  }
});

test('functions that are slow on purpose cost more', () => {
  for (const call of [
    'htpasswd "a" "b"',
    'bcrypt "a"',
    'derivePassword 1 "long" "a" "b" "c"',
    'genPrivateKey "rsa"',
  ]) {
    assert.match(failure(`{{ range 100 }}{{ ${call} }}{{ end }}`, {}, { maxSteps: 200_000 }), LIMIT, call);
  }
});

test('values that contain themselves', () => {
  const cycle = '{{ $d := dict }}{{ $_ := set $d "d" $d }}';
  for (const use of [
    '{{ $d }}',
    '{{ mustToJson $d }}',
    '{{ deepCopy $d }}',
    '{{ printf "%#v" $d }}',
    '{{ quote $d }}',
  ]) {
    failure(cycle + use);
  }
  failure(`${cycle}{{ $e := dict }}{{ $_ := set $e "d" $e }}{{ deepEqual $d $e }}`);
  const functions = applicationSetFunctions({ parseYaml, stringifyYaml });
  failure(`${cycle}{{ toYaml $d }}`, {}, { functions });
});

test('the budget covers nested templates', () => {
  const functions = applicationSetFunctions({ parseYaml, stringifyYaml });
  assert.match(failure('{{ tpl "{{ range until 1000000 }}{{ end }}" . }}', {}, { functions }), LIMIT);
  assert.match(failure('{{ range 1000000 }}{{ $_ := tpl "{{ . }}" . }}{{ end }}', {}, { functions }), LIMIT);
});

test('recursion stops', () => {
  assert.match(
    failure('{{ define "a" }}{{ template "a" . }}{{ end }}{{ template "a" . }}'),
    /exceeded maximum template depth/,
  );
  assert.match(
    failure('{{ define "a" }}{{ template "a" . }}{{ template "a" . }}{{ end }}{{ template "a" . }}'),
    /exceeded maximum template depth/,
  );
});

test('deep nesting works up to a limit', () => {
  const nested = (open: string, inner: string, close: string, depth: number): string =>
    open.repeat(depth) + inner + close.repeat(depth);
  assert.equal(renderTemplate(`{{ ${nested('(', '1', ')', 900)} }}`, {}), '1');
  assert.equal(renderTemplate(nested('{{if true}}', 'x', '{{end}}', 900), {}), 'x');
  assert.equal(renderTemplate(nested('{{range 1}}', 'x', '{{end}}', 900), {}), 'x');
  assert.equal(renderTemplate(`{{ ${nested('(print ', '1', ')', 900)} }}`, {}), '1');
  for (const depth of [1001, 100_000]) {
    failure(`{{ ${nested('(', '1', ')', depth)} }}`);
    failure(nested('{{if true}}', 'x', '{{end}}', depth));
    failure(nested('{{with 1}}', 'x', '{{end}}', depth));
    failure(`{{if false}}${'{{else if false}}'.repeat(depth)}{{end}}`);
  }
});

test('deeply nested data', () => {
  let data: unknown = 'x';
  for (let i = 0; i < 100_000; i++) data = [data];
  failure('{{ . }}', data);
  // `toJson` gives an empty text instead of an error.
  assert.equal(renderTemplate('{{ toJson . }}', data), '');
  failure('{{ mustToJson . }}', data);
  failure('{{ mustFromJson . }}', '['.repeat(100_000));
});

test('large inputs are parsed in linear time', () => {
  const start = performance.now();
  parseTemplate('t', '{{ .a }}'.repeat(50_000));
  parseTemplate('t', `{{ print ${'"a" '.repeat(50_000)} }}`);
  parseTemplate('t', 'x'.repeat(5_000_000));
  for (const text of ['{{ "', '{{ `', '{{/*', '{{ ', '{{ 1']) failure(text + ' a'.repeat(100_000));
  assert.ok(performance.now() - start < 5000);
});

test('limits can be changed', () => {
  assert.match(
    failure('{{ range 100 }}{{ end }}', {}, { maxSteps: 50 }),
    /^template exceeded its budget of 50 steps$/,
  );
  assert.match(
    failure('12345678901', {}, { maxOutputLength: 10 }),
    /^template produced more than 10 characters$/,
  );
  assert.equal(renderTemplate('1234567890', {}, { maxOutputLength: 10 }), '1234567890');
});

test('regular expressions cannot backtrack', () => {
  const start = performance.now();
  const data = { text: `${'a'.repeat(50_000)}!` };
  assert.equal(renderTemplate('{{ regexMatch "^(a+)+$" .text }}', data), 'false');
  assert.equal(renderTemplate('{{ regexMatch "(a|a)*(a|a)*(a|a)*b" .text }}', data), 'false');
  for (const call of [
    'regexFindAll "x(.*y)?" $s -1',
    'regexReplaceAll "x(.*y)?" $s ""',
    'regexSplit "x(.*y)?" $s -1',
  ]) {
    assert.match(failure(`{{ $s := repeat 100000 "x" }}{{ ${call} }}`), LIMIT);
  }
  failure(`{{ mustRegexMatch "${'['.repeat(9000)}<" "" }}`);
  assert.ok(performance.now() - start < 5000);
});

test('names from Object.prototype are ordinary keys', () => {
  const data = JSON.parse('{"__proto__": {"polluted": "own"}, "constructor": 1}') as unknown;
  assert.equal(renderTemplate('{{ .__proto__.polluted }} {{ .constructor }}', data), 'own 1');
  assert.equal(
    renderTemplate('{{ .toString }} {{ .valueOf }} {{ index . "hasOwnProperty" }}', {}),
    '<no value> <no value> <no value>',
  );
  assert.equal(renderTemplate('{{ .__proto__ }} {{ (dict).constructor }}', {}), '<no value> <no value>');
  const text = `{{ $d := dict "__proto__" (dict "polluted" "yes") }}{{ $m := merge (dict) $d (fromJson "{\\"__proto__\\":{\\"x\\":1}}") }}{{ $m }} {{ toJson $m }}`;
  assert.equal(
    renderTemplate(text, {}),
    'map[__proto__:map[polluted:yes x:1]] {"__proto__":{"polluted":"yes","x":1}}',
  );
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const functions = applicationSetFunctions({ parseYaml, stringifyYaml });
  assert.equal(
    renderTemplate('{{ $d := dict "__proto__" (dict "polluted" "yes") }}{{ toYaml $d }}', {}, { functions }),
    '__proto__:\n  polluted: "yes"',
  );
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  for (const name of ['constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
    assert.match(failure(`{{ ${name} }}`), /not defined$/);
    assert.match(failure(`{{ template "${name}" }}`), /not defined$/);
    assert.match(failure(`{{ $${name} }}`), /undefined variable/);
  }
});

test('data that contains itself', () => {
  const data: Record<string, unknown> = { a: 1 };
  data.self = data;
  assert.equal(renderTemplate('{{ .a }}', data), '1');
  failure('{{ . }}', data);
});

test('data that is not JSON', () => {
  const inherited = Object.create({ secret: 'x' }) as object;
  assert.throws(() => renderTemplate('{{ .secret }}', inherited), ArgoError);
  assert.equal(renderTemplate('{{ .a }}', { a: undefined }), '<no value>');
  for (const value of [Symbol('x'), () => 1]) {
    assert.throws(() => renderTemplate('{{ .a }}', { a: value }), ArgoError);
  }
});
