/** Random YAML texts: documents built from fragments, and real ones with small changes. */
import type { Random } from '../support/conformance.ts';

const WORDS =
  `a b key kind name x-y 0 1 -1 012 0o7 1.5 1e3 1_0 .5 -0.0 1e400 1e39 0.1 16777217.5 1e-7 ~ null true no y 2001-01-01 '' "" "q" 'q' "a b" 'it''s' "\\n" "\\x41"
"\\u00e9" "\\/" "\\ud800" "\\q" << *a *b &a &b !!str !!int !!float !!null !!bool !!binary !!map !!seq ! !x !e!y !<z> !<tag:yaml.org,2002:int>
aGk= é 日本 😀 .inf .nan a:b a#b #c http://x/y?z=1 {} [] {{x}} \${x} a,b [a] {a: %a @a \`a a\\b "'" '"' -a ?a :a - -- --- ... =`
    .split(/\s+/)
    .filter(Boolean)
    // The first one is not UTF-8.
    .concat('!!binary kpvd', '!!binary w6k=');
const JOINS =
  ': |: |:|: |- |- |? |, |,|[|]|{|}|[ | ]|{ | }|\n|\n|\n|\n  |\n  |\n    |\n- |\n  - |\n\n|\n \n|\n\t|\t| \t| | |  | #c\n|#|\n# c\n|\n---\n|\n...\n|--- |%YAML 1.1\n--- |%TAG ! x:\n---\n|%TAG !e! tag:yaml.org,2002:\n--- |%FOO\n|\r\n|\r|\x85|\u2028|\u2029|\ufeff|\xa0| |\n  <<: | |\n  |>\n  ||-\n|>+\n|>-\n    ||2\n  ||+1\n|>3-\n |\\\n|\\|"|\'|"|\''
    .split('|')
    .concat(['|\n  ', '|\n', '|-\n  ', '|+\n', '|2\n   ', '|0\n', '| #c\n ', '>\n  ', '>\n']);

/** A document made of words and indicators in random order. */
export function randomDocument(random: Random): string {
  let text = '';
  for (let left = 1 + random.int(14); left > 0; left--) {
    text += random.chance(0.55) ? random.pick(WORDS) : random.pick(JOINS);
  }
  return random.chance(0.7) ? `${text}\n` : text;
}

/** A document that is mostly valid: nested collections in random styles. */
export function randomTree(random: Random): string {
  const breakLine = random.pick(['\n', '\n', '\n', '\r\n']);
  const lines = blockNode(random, 0, 0);
  const text = lines.join(breakLine);
  return random.chance(0.8) ? text + breakLine : text;
}

/** Whether JSON can carry a text to the oracle: it has no half of a surrogate pair. */
export const isWellFormed = (text: string): boolean => !/\p{Cs}/u.test(text);

const pad = (width: number): string => ' '.repeat(width);

function randomScalar(random: Random, isFlow: boolean): string {
  const word = random.pick(WORDS);
  if (random.chance(0.15))
    return `"${word.replaceAll('"', '\\"')} ${random.pick(WORDS).replaceAll('"', '')}"`;
  if (random.chance(0.1)) return `'${word.replaceAll("'", "''")}'`;
  if (random.chance(0.1) && !isFlow) return `${word} ${random.pick(WORDS)}`;
  return word;
}

function flowNode(random: Random, depth: number): string {
  const kind = random.int(depth > 3 ? 3 : 6);
  if (kind < 3) return randomScalar(random, true);
  const space = random.pick(['', ' ', ' ', '\n', '\n  ', ' # c\n ', '\t']);
  const items = Array.from({ length: random.int(4) }, () => {
    const item = flowNode(random, depth + 1);
    if (kind === 5 || random.chance(0.15)) {
      return `${random.chance(0.1) ? '? ' : ''}${randomScalar(random, true)}${random.pick([': ', ': ', ':', ' : ', ''])}${item}`;
    }
    return item;
  });
  const last = random.chance(0.15) ? ',' : '';
  const body = `${space}${items.join(`,${space}`)}${last}${random.pick(['', space])}`;
  return kind === 5 ? `{${body}}` : `[${body}]`;
}

function blockNode(random: Random, indent: number, depth: number): string[] {
  const properties = random.chance(0.1) ? `${random.pick(['&a', '&b', '!!str', '!x', '&a !!int'])} ` : '';
  const kind = random.int(depth > 4 ? 5 : 11);
  if (kind < 3) return [properties + randomScalar(random, false)];
  if (kind === 3) return [properties + flowNode(random, 0)];
  if (kind === 4) return [properties + blockScalarHeader(random), ...blockScalarLines(random, indent)];
  const step = 1 + random.int(4);
  const lines: string[] = properties === '' ? [] : [properties];
  for (let left = 1 + random.int(4); left > 0; left--) {
    const width = random.chance(0.03) ? indent + random.int(3) : indent;
    if (random.chance(0.05)) lines.push(pad(random.int(6)) + random.pick(['', '# c', '#', '\t']));
    if (kind < 8) {
      const child = blockNode(random, width + step + 1, depth + 1);
      lines.push(`${pad(width)}-${pad(step)}${child[0] ?? ''}`, ...child.slice(1));
      continue;
    }
    const key = random.chance(0.08) ? '<<' : randomScalar(random, false);
    const isSequence = random.chance(0.2);
    const child = blockNode(random, isSequence ? width : width + step, depth + 1);
    const start = `${pad(width)}${random.chance(0.05) ? '? ' : ''}${key}:`;
    const [first = '', ...rest] = child;
    if (rest.length > 0 && !/[|>]/.test(first) && first.trim() !== '')
      lines.push(start, pad(width + step) + first);
    else lines.push(`${start} ${first}`);
    lines.push(...rest);
  }
  if (lines[0] !== undefined && properties === '') lines[0] = lines[0].slice(depth === 0 ? 0 : indent);
  return lines;
}

const blockScalarHeader = (random: Random): string =>
  random.pick(['|', '>']) +
  random.pick(['', '', '', '-', '+', '2', '1-', '+3']) +
  random.pick(['', '', ' ', ' # c']);

function blockScalarLines(random: Random, indent: number): string[] {
  return Array.from({ length: random.int(5) }, () => {
    if (random.chance(0.25)) return pad(random.int(indent + 4));
    const width = random.chance(0.8) ? indent + 2 : random.int(indent + 5);
    return pad(width) + randomScalar(random, false) + random.pick(['', '', ' ', ' \t', ': x', ' # c']);
  });
}

const SNIPPETS =
  `[|]|{|}|"|'|:|: |-|- |?|? |,|#| #|&a |*a|!|!!int |%| |  |\t|\n|\n\n|\r\n|\r|\\|\\n|---|\n---\n|...|<<: |\n|~|0|é|😀|\x85|\u2028|\ufeff|\x01|\x7f|\ud800|\ufffe|\0|\xa0|@|\`|=`
    .split('|')
    .concat('|', '|-\n', '>', '>+2');

/** The text with a few random changes: characters added, removed or replaced, lines moved or indented differently. */
export function mutate(random: Random, text: string): string {
  let result = text;
  for (let left = 1 + random.int(3); left > 0; left--) {
    const at = random.int(result.length + 1);
    const lineStart = result.lastIndexOf('\n', at - 1) + 1;
    const nextLine = result.indexOf('\n', at) + 1 || result.length;
    switch (random.int(8)) {
      case 0:
      case 1:
        result = result.slice(0, at) + random.pick(SNIPPETS) + result.slice(at);
        break;
      case 2:
        result = result.slice(0, at) + result.slice(at + 1 + random.int(3));
        break;
      case 3:
        result = result.slice(0, at) + random.pick(SNIPPETS) + result.slice(at + 1);
        break;
      case 4:
        result = result.slice(0, lineStart) + pad(1 + random.int(3)) + result.slice(lineStart);
        break;
      case 5:
        result = result.slice(0, lineStart) + result.slice(lineStart).replace(/^ {1,2}/, '');
        break;
      case 6:
        result = result.slice(0, lineStart) + result.slice(nextLine);
        break;
      case 7:
        result = result.slice(0, nextLine) + result.slice(lineStart, nextLine) + result.slice(nextLine);
        break;
    }
  }
  return result;
}

/** The text with something long in front, or inside, so that go-yaml reads it in several pieces. */
export function lengthen(random: Random, text: string): string {
  const filler =
    random.pick(['# ', 'k: ', '"', '- ', '\ufeff', '# é']) + random.pick(['x', 'x ', 'é', '😀', 'x\n']);
  const long = filler + random.pick(['x', '-', ' ', 'é', '日', '😀', '# x\n']).repeat(random.int(700));
  const at = random.pick([
    0,
    random.int(text.length + 1),
    text.indexOf('\n', random.int(text.length + 1)) + 1,
  ]);
  return `${text.slice(0, at)}${long}${random.pick(['', '\n', '\n', '"\n', ': '])}${text.slice(at)}`;
}

/** A document whose nodes refer to each other often. */
export function randomAliases(random: Random): string {
  const names = ['a', 'b', 'c', 'd'];
  const node = (depth: number): string => {
    const anchor = random.chance(0.4) ? `&${random.pick(names)} ` : '';
    const kind = random.int(depth > 4 ? 3 : 7);
    if (kind < 2) return `*${random.pick(names)}`;
    if (kind === 2)
      return anchor + random.pick(['1', 'x', '1.0', '~', '<<', '"y"', '.inf', '18446744073709551615']);
    const items = Array.from({ length: random.int(4) }, () => node(depth + 1));
    if (kind < 5) return `${anchor}[${items.join(', ')}]`;
    return `${anchor}{${items.map((item) => `${random.pick(['<<', '<<', 'x', 'y', 'z', '? *a', '1', '~'])}: ${item}`).join(', ')}}`;
  };
  return (
    names
      .map((name) => `${name}: &${name} ${random.pick(['1', 'x', '{x: 1, y: 2}', '[1, x]', '{y: 3}'])}\n`)
      .join('') + Array.from({ length: 1 + random.int(4) }, (_, i) => `n${i}: ${node(0)}\n`).join('')
  );
}

const STREAM_JOINS = [
  '\n---\n',
  '\n---\n',
  '\n---\n',
  '\n--- # c\n',
  '\n---',
  '---\n',
  '\n--- \n',
  '\n---x\n',
  '\n----\n',
  '\n...\n',
  '\n',
  '\n\n',
  ' ',
  '',
  ',',
  '\r\n---\r\n',
  '\n---\n---\n',
  '\n ---\n',
  '\n--- {a: 1}\n',
  '\n---\t\n',
  '\x85',
  ' \v\n',
  '\ufffd\n',
];

/** Several documents one after another: YAML, JSON, or both. */
export function randomStream(random: Random): string {
  const isJson = random.chance(0.5);
  let text = random.pick(['', '', '', '\n', '---\n', ' ', '# c\n', '\ufeff', '---', '\u2003']);
  for (let left = 1 + random.int(5); left > 0; left--) {
    const kind = random.int(10);
    if (isJson && kind < 7) text += randomJson(random, 0);
    else if (kind < 8)
      text += random.pick([
        'a: 1',
        'b: [1, 2]',
        '- x',
        'x',
        '{a: 1}',
        '',
        '~',
        '# c',
        'a: "\\x7f\\N"',
        'b: |\n  ---',
      ]);
    else text += random.chance(0.5) ? randomTree(random) : randomDocument(random);
    if (left > 1 || random.chance(0.5)) text += random.pick(STREAM_JOINS);
  }
  return random.chance(0.3) ? mutateJson(random, text) : text;
}

const JSON_SCALARS = [
  '1',
  '-0',
  '1.50',
  '1e5',
  '-1.5E-7',
  '18446744073709551616',
  'true',
  'false',
  'null',
  '""',
  '"a b"',
  '"\\u00e9\\ud83d\\ude00"',
  '"\\/\\b\\n"',
  '"é😀"',
  '"\x7f"',
  '"x\x85y"',
  '"\\ud800"',
  '"<&>"',
  '"---"',
];

function randomJson(random: Random, depth: number): string {
  const kind = random.int(depth === 0 ? 5 : depth > 3 ? 2 : 6);
  const space = random.pick(['', '', '', ' ', '\n', '\n  ', '\r\n\t']);
  if (depth > 0 && kind < 3) return random.pick(JSON_SCALARS);
  const items = Array.from(
    { length: random.int(4) },
    () => randomJson(random, depth + 1) + random.pick(['', space]),
  );
  if (depth > 0 && kind === 3) return `[${space}${items.join(`,${space}`)}]`;
  return `{${space}${items.map((item) => `${random.pick(['"a"', '"b"', '"kind"', '"a"', '"é"', '"\\u0041"'])}${random.pick(['', space])}:${space}${item}`).join(`,${space}`)}}`;
}

const JSON_SNIPPETS = [
  '{',
  '}',
  '[',
  ']',
  '"',
  ',',
  ':',
  '\\',
  '\\u',
  '\\u1',
  '-',
  '.',
  'e',
  '0',
  '1',
  'n',
  't',
  ' ',
  '\n',
  '\x00',
  'é',
  '`',
  "'",
];

function mutateJson(random: Random, text: string): string {
  const at = random.int(text.length + 1);
  if (random.chance(0.25)) return text.slice(0, at);
  return text.slice(0, at) + random.pick(JSON_SNIPPETS) + text.slice(at + random.int(2));
}
