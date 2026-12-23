import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manifestsToYaml } from '../../src/commit/manifest-yaml.ts';
import { Random, SEED } from '../support/conformance.ts';
import { answerOf, askOriginal } from './support.ts';

const ITEMS = [
  ...[
    'a',
    'b',
    'Z',
    'é',
    '1',
    '0',
    '01',
    '10',
    '9',
    '_',
    '-',
    '.',
    '/',
    ':',
    ' ',
    ': ',
    ' #',
    '#',
    '- ',
    '? ',
  ],
  ...[
    '\n',
    '\n\n',
    '\t',
    '\r',
    '\r\n',
    '\u0085',
    '\u2028',
    '\u2029',
    '\ufeff',
    '\u00a0',
    '\ufffd',
    '\ud800',
    '😀',
  ],
  ...[
    '"',
    "'",
    '\\',
    '\0',
    '\x07',
    '\x1b',
    '\x7f',
    '\x80',
    '{',
    '}',
    '[',
    ']',
    ',',
    '&',
    '*',
    '!',
    '|',
    '>',
    '%',
  ],
  ...[
    '@',
    '`',
    '~',
    '=',
    '<<',
    '<',
    '---',
    '...',
    'true',
    'null',
    'no',
    'Yes',
    'on',
    'y',
    '.inf',
    '.nan',
    '1e3',
  ],
  ...[
    '0x1f',
    '0b1',
    '0o7',
    '1_000',
    '1:30',
    '2020-01-02',
    '2020-01-02T03:04:05Z',
    '+1',
    '-',
    'ß',
    '中',
    'ⅷ',
    '٣',
  ],
];
const NUMBERS = [
  ...[
    '0',
    '-0',
    '1',
    '-7',
    '1.0',
    '1.5',
    '0.1',
    '1e3',
    '1E+21',
    '1e-7',
    '123456789012',
    '9223372036854775807',
  ],
  ...[
    '-9223372036854775808',
    '9223372036854775808',
    '1000000.5',
    '100000',
    '1e20',
    '1e21',
    '3.141592653589793',
  ],
];

const text = (random: Random): string => {
  const length = random.chance(0.03) ? 40 + random.int(60) : random.int(6);
  return Array.from({ length }, () => random.pick(ITEMS)).join('');
};

function value(random: Random, depth: number): string {
  const kind = random.int(depth > 4 ? 6 : 10);
  if (kind < 4) return JSON.stringify(text(random));
  if (kind === 4) return random.pick(NUMBERS);
  if (kind === 5) return random.pick(['true', 'false', 'null', '[]', '{}']);
  const items = Array.from({ length: random.int(4) }, () => value(random, depth + 1));
  if (kind < 8) return `[${items.join(',')}]`;
  return `{${items.map((item) => `${JSON.stringify(text(random))}:${item}`).join(',')}}`;
}

const manifest = (random: Random): string =>
  `{"kind":"ConfigMap",${JSON.stringify(text(random))}:${value(random, 0)},"data":${value(random, 0)}}`;

const DEPLOYMENT = JSON.stringify({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'guestbook-ui', annotations: { 'example.com/config': '{"a": 1}\n', on: 'yes' } },
  spec: {
    replicas: 1,
    template: {
      spec: { containers: [{ args: ['--port', '8080'], command: ['sh', '-c', 'echo a\necho b\n'] }] },
    },
  },
});

test('writes manifests with the same bytes as the original', async () => {
  const random = new Random(SEED);
  const long = Array.from({ length: 127 }, () => 'k').join('');
  const cases = [
    [],
    ['{"kind":"A"}', '{"kind":"B","b":{}}'],
    [DEPLOYMENT, DEPLOYMENT],
    [`{"kind":"A","${long}k":1,"${long}kk":1,"${long}é":{"a":[1]}}`],
    ['{"kind":"A","a10":1,"a9":1,"a09":1,"a009":1,"b":1,"a":1,"aB":1,"a-1":1,"1a":1,"10":1,"9":1}'],
    ...[
      '{',
      '',
      'null',
      '[]',
      '[{"kind":"A"}]',
      '{"kind":""}',
      '{"a":1}',
      '{"kind":"A"} x',
      '{"kind":1}',
      '"x"',
      '1',
      ' true',
      '1.5',
    ].map((broken) => [broken]),
    ['{"kind":"A"}', '{"kind":"List","items":[]}', '{"kind":"List","items":[{"kind":"B"}]}'],
    ...Array.from({ length: 1500 }, () => Array.from({ length: 1 + random.int(2) }, () => manifest(random))),
  ];
  const answers = askOriginal('commit/manifests', 'manifests', cases);
  for (const [index, manifests] of cases.entries()) {
    const actual = await answerOf(() => manifestsToYaml(manifests));
    assert.deepEqual(actual, answers[index], JSON.stringify(manifests));
  }
});
