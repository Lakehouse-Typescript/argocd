/** Configurations of proxy extensions: accepted, refused and understood as by the original. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorMessage } from '../../../src/errors.ts';
import { silentLogger } from '../../../src/log.ts';
import { type ExtensionConfig, readExtensions } from '../../../src/server/extension/config.ts';
import { originalAnswers } from '../../support/conformance.ts';

const secrets = {
  secret: ' sesame \n',
  url: 'http://from-secret.example.com',
  number: '0123',
  yaml: '{a: b}',
  'wrong-url': 'http://a password/',
};

/** Data of `extension.config` (without a name) and of `extension.config.<name>`. */
const cases: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'nothing at all': {},
  'an empty text': { '': '' },
  null: { '': 'null' },
  'a text': { '': 'abc' },
  'a list': { '': '- a' },
  'broken YAML': { a: 'services: [' },
  'one of several': {
    '': `extensions:
- name: a
  backend:
    services:
    - url: http://a.example.com:8080/base?q=1
      headers:
      - name: some-header
        value: $secret
- name: b
  backend:
    services:
    - url: https://user:password@b.example.com
`,
  },
  'one of its own': { a: 'services: [{url: "http://a.example.com"}]' },
  'both ways': {
    '': 'extensions: [{name: b, backend: {services: [{url: "http://b.example.com"}]}}]',
    a: 'services: [{url: "http://a.example.com"}]',
  },
  'the same name twice': {
    '': 'extensions: [{name: a, backend: {services: [{url: "http://b.example.com"}]}}]',
    a: 'services: [{url: "http://a.example.com"}]',
  },
  'no name': { '': 'extensions: [{backend: {services: [{url: "http://a.example.com"}]}}]' },
  'no backend': { '': 'extensions: [{name: a}]' },
  'a name with a slash': { '': 'extensions: [{name: a/b, backend: {services: [{url: "http://a"}]}}]' },
  'a name with a dot': { 'a.b': 'services: [{url: "http://a.example.com"}]' },
  'a name with a line break': {
    '': 'extensions: [{name: "a\\n", backend: {services: [{url: "http://a"}]}}]',
  },
  'a number as name': {
    '': 'extensions: [{name: 12, backend: {services: [{url: "http://a.example.com"}]}}]',
  },
  'no services': { a: 'services: null' },
  'an empty list of services': { a: 'services: []' },
  'a map of services': { a: 'services: {url: "http://a"}' },
  'a service that is a text': { a: 'services: [a]' },
  'no URL': { a: 'services: [{cluster: {name: x}}]' },
  'a URL in other letters': { a: 'services: [{URL: "http://a.example.com"}]' },
  'a list as URL': { a: 'services: [{url: [a]}]' },
  'a URL without host': { a: 'services: [{url: a.example.com}]' },
  'a URL with a wrong host': { a: 'services: [{url: "http://a b/"}]' },
  'a URL with a wrong escape': { a: 'services: [{url: "http://a/%zz"}]' },
  'a URL from a secret': { a: 'services: [{url: $url}]' },
  'a header without name': { a: 'services: [{url: "http://a", headers: [{value: x}]}]' },
  'a header without value': { a: 'services: [{url: "http://a", headers: [{name: x}]}]' },
  'other values': {
    a: `services:
- url: http://a.example.com
  headers:
  - {name: X-Number, value: 10}
  - {name: X-Octal, value: 010}
  - {name: X-Fraction, value: 1.50}
  - {name: X-Flag, value: true}
  - {name: X-Secret-Number, value: $number}
  - {name: X-Yaml, value: $yaml}
  - {name: X-Missing, value: $missing}
`,
  },
  'the same header twice': {
    a: 'services: [{url: "http://a", headers: [{name: x, value: 1}, {name: X, value: 2}]}]',
  },
  'several services': {
    a: `services:
- url: http://one.example.com
  cluster: {name: one, server: https://one}
- url: http://two.example.com
  cluster: {name: two}
- url: http://three.example.com
  cluster: {server: https://three}
`,
  },
  'several services, one without cluster': {
    a: 'services: [{url: "http://a", cluster: null}, {url: "http://b", cluster: {name: b}}]',
  },
  'a cluster without fields': { a: 'services: [{url: "http://a", cluster: {}}]' },
  'only one service with a cluster': { a: 'services: [{url: "http://a", cluster: {name: x}}]' },
  'fields that nobody knows': { a: 'other: 1\nservices: [{url: "http://a", other: 1}]' },
  'wrong limits': { a: 'connectionTimeout: soon\nmaxIdleConnections: x\nservices: [{url: "http://a"}]' },
  'an anchor': { a: 'x: &x {url: "http://a.example.com"}\nservices: [*x]' },
};

/** What the original finds, in its words. */
interface OriginalService {
  readonly key: string;
  readonly scheme: string;
  readonly host: string;
  readonly headers: Readonly<Record<string, string[]>>;
}

/** Our extensions in the words of the original: a service for each way to find it. */
function described(extensions: readonly ExtensionConfig[]): Record<string, OriginalService[]> {
  const entries = extensions.map(({ name, services }): [string, OriginalService[]] => {
    const found = services.flatMap(({ scheme, host, cluster, headers }) => {
      const fields: Record<string, string[]> = {};
      for (const { name: header, value } of headers)
        fields[header.replace(/(?:^|-)[a-z]/g, (start) => start.toUpperCase())] = [value];
      const keys =
        services.length === 1 || !cluster
          ? [' ']
          : [
              ...(cluster.name ? [`${cluster.name} `] : []),
              ...(cluster.server ? [` ${cluster.server}`] : []),
              ...(cluster.name && cluster.server ? [`${cluster.name} ${cluster.server}`] : []),
            ];
      return keys.map((key) => ({ key: `{${name} ${key}}`, scheme, host, headers: fields }));
    });
    return [name, found.sort((a, b) => (a.key < b.key ? -1 : 1))];
  });
  return Object.fromEntries(entries);
}

const read = (config: Readonly<Record<string, string>>): ExtensionConfig[] =>
  readExtensions(new Map(Object.entries(config)), new Map(Object.entries(secrets)), silentLogger);

test('extensions are the same as in the original', () => {
  const calls = Object.values(cases).map((config) => ({
    op: 'extensions',
    p: { Config: config, Secrets: secrets, Names: ['a', 'b', '12', 'a.b'] },
  }));
  const answers = originalAnswers(
    'server-application/extension-configs',
    calls,
    '/opt/oracle/bin/oracle-application-server',
  );
  for (const [index, [name, config]] of Object.entries(cases).entries()) {
    const { result, error } = answers[index] ?? {};
    // The original calls this one an error, but only writes it to the log.
    if (error !== undefined && name !== 'nothing at all') {
      assert.throws(
        () => read(config),
        (ours: Error) => {
          const isOurOwnText = /invalid extension config|failed to parse proxy URL/.test(ours.message);
          return isOurOwnText || error.endsWith(ours.message);
        },
        `${name}: ${error}`,
      );
      continue;
    }
    const expected: Record<string, OriginalService[]> = {};
    for (const [key, services] of Object.entries((result ?? {}) as Record<string, OriginalService[]>))
      expected[key] = services.map(({ key: found, scheme, host, headers }) => ({
        key: found,
        scheme,
        host,
        headers,
      }));
    assert.deepEqual(described(read(config)), expected, name);
  }
});

test('limits stand where the documentation says', () => {
  const limitsOf = (yaml: string): object | undefined =>
    read({ a: `${yaml}\nservices: [{url: "http://a"}]` })[0]?.limits;
  const defaults = {
    connectionTimeoutMs: 2000,
    keepAliveMs: 15_000,
    idleConnectionTimeoutMs: 60_000,
    maxIdleConnections: 30,
  };
  assert.deepEqual(limitsOf(''), defaults);
  assert.deepEqual(
    limitsOf('connectionTimeout: 1.5s\nkeepAlive: 1m\nidleConnectionTimeout: 9000000\nmaxIdleConnections: 7'),
    { connectionTimeoutMs: 1500, keepAliveMs: 60_000, idleConnectionTimeoutMs: 9, maxIdleConnections: 7 },
  );
  assert.deepEqual(limitsOf('connectionTimeout: soon\nkeepAlive: [1]\nmaxIdleConnections: 1.5'), defaults);
  // More than a timer can count, and less than nothing.
  assert.deepEqual(limitsOf('connectionTimeout: 100000h\nidleConnectionTimeout: -1s'), {
    ...defaults,
    connectionTimeoutMs: 2 ** 31 - 1,
    idleConnectionTimeoutMs: 0,
  });
});

test('errors do not tell secrets', () => {
  assert.throws(
    () => read({ a: 'services: [{url: $wrong-url}]' }),
    (error) => !errorMessage(error).includes('password'),
  );
});
