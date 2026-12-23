/**
 * Reads config files like the AWS SDK for Go, with the files of its own test.
 *
 * `RECORD=1 AWS_SDK=... node --test test/cloud/aws-ini.test.ts` collects them again; `AWS_SDK` is the directory of the
 * module `github.com/aws/aws-sdk-go-v2/config`.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type IniSection, parseIni } from '../../src/cloud/aws-ini.ts';

const FIXTURE = join(import.meta.dirname, '../fixtures/cloud/aws-ini.json');

interface IniCase {
  readonly name: string;
  readonly text: string;
  /** Only sections and settings that the file must have. */
  readonly expected: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

function collect(directory: string): IniCase[] {
  const read = (name: string): string => readFileSync(join(directory, name), 'utf8');
  return readdirSync(directory)
    .filter((name) => !name.endsWith('_expected'))
    .map((name) => ({ name, text: read(name), expected: JSON.parse(read(`${name}_expected`)) }));
}

if (process.env.RECORD && process.env.AWS_SDK) {
  const cases = collect(join(process.env.AWS_SDK, 'internal/ini/testdata/valid'));
  writeFileSync(FIXTURE, `${JSON.stringify(cases, undefined, 1)}\n`);
}

/** Writes nested settings like `%v` in Go. */
const shown = (value: ReturnType<IniSection['get']>): string => {
  if (typeof value !== 'object') return value ?? '';
  const inner = [...value].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => `${key}:${item}`);
  return `map[${inner.join(' ')}]`;
};

describe('the config files of AWS', () => {
  for (const { name, text, expected } of JSON.parse(readFileSync(FIXTURE, 'utf8')) as IniCase[]) {
    it(name, () => {
      const sections = parseIni(text);
      for (const [sectionName, settings] of Object.entries(expected)) {
        const section = sections.get(sectionName);
        assert.ok(section, `no section ${sectionName}`);
        const found = Object.keys(settings).map((key) => [key, shown(section.get(key))]);
        assert.deepEqual(Object.fromEntries(found), settings);
      }
    });
  }

  it('may have names that JavaScript gives to objects', () => {
    const sections = parseIni('[__proto__]\n__proto__ = a\nconstructor = b\n');
    assert.deepEqual(
      [...(sections.get('__proto__') ?? [])],
      [
        ['__proto__', 'a'],
        ['constructor', 'b'],
      ],
    );
  });

  it('are read in linear time', () => {
    const start = performance.now();
    parseIni(`[a]\n${' '.repeat(200_000)}x\n${'['.repeat(200_000)}\nk = ${'" ;'.repeat(100_000)}`);
    assert.ok(performance.now() - start < 2000);
  });
});
