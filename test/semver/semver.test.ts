import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ArgoError } from '../../src/errors.ts';
import {
  compareVersions,
  parseConstraint,
  parseVersion,
  SemverError,
  tryParseVersion,
  Version,
} from '../../src/semver/index.ts';

const read = (name: string): string =>
  readFileSync(new URL(`../fixtures/semver/${name}`, import.meta.url), 'utf8');
const { against } = JSON.parse(read('inputs.json')) as { against: string[] };
/** The fields are described in test/fixtures/semver/README.md. */
type Row = Readonly<Record<string, unknown>> & { readonly v?: string; readonly q?: string };
const ROWS = read('results.jsonl')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as Row);

function attempt(run: () => Record<string, unknown>): Record<string, unknown> {
  try {
    // The oracle leaves out empty fields.
    return Object.fromEntries(
      Object.entries(run()).filter(([, value]) => value !== '' && value !== undefined),
    );
  } catch (error) {
    assert.ok(error instanceof SemverError, String(error));
    assert.ok(error instanceof ArgoError);
    assert.equal(error.code, 'INVALID_ARGUMENT');
    return { e: error.message };
  }
}

test('versions are parsed and ordered like in Go', () => {
  const valid: Version[] = [];
  const rows = ROWS.filter((row) => row.v !== undefined);
  assert.ok(rows.length > 250);
  for (const { v: text = '', ...expected } of rows) {
    const actual = attempt(() => {
      const version = parseVersion(text);
      const order = valid.map((other) => '<=>'[Math.sign(compareVersions(version, other)) + 1]).join('');
      valid.push(version);
      return { s: String(version), c: order };
    });
    assert.deepEqual(actual, expected, JSON.stringify(text));
  }
});

test('constraints accept the same versions as in Go, for the same reasons', () => {
  const versions = against.map(parseVersion);
  const rows = ROWS.filter((row) => row.q !== undefined);
  assert.ok(rows.length > 500);
  for (const { q: text = '', ...expected } of rows) {
    const actual = attempt(() => {
      const constraint = parseConstraint(text);
      const bits = (includePrerelease: boolean): string =>
        versions.map((version) => (constraint.check(version, { includePrerelease }) ? '1' : '0')).join('');
      const refused = versions.filter((version) => !constraint.check(version));
      const reasons =
        refused.length === 0 ? undefined : [refused[0]!, refused.at(-1)!].map((v) => constraint.explain(v));
      return { s: String(constraint), m: bits(false), i: bits(true), r: reasons };
    });
    assert.deepEqual(actual, expected, JSON.stringify(text));
  }
});

test('the parts of a version', () => {
  const version = parseVersion('v1.2-rc.1+build.5');
  assert.deepEqual(
    [version.major, version.minor, version.patch, version.prerelease, version.metadata, version.original],
    [1n, 2n, 0n, 'rc.1', 'build.5', 'v1.2-rc.1+build.5'],
  );
  assert.equal(String(version), '1.2.0-rc.1+build.5');
  assert.equal(new Version(1n, 0n, 0n).original, '1.0.0');
  assert.equal(version.compare(parseVersion('1.2.0')), -1);
});

test('sorting, newest first', () => {
  const sorted = ['1.0.0', '1.0.0-rc.10', 'v2', '1.0.0-rc.2', '1.10', '1.9'].map(parseVersion);
  sorted.sort((a, b) => compareVersions(b, a));
  assert.deepEqual(
    sorted.map((version) => version.original),
    ['v2', '1.10', '1.9', '1.0.0', '1.0.0-rc.10', '1.0.0-rc.2'],
  );
});

test('tryParseVersion', () => {
  assert.equal(tryParseVersion('HEAD'), undefined);
  assert.equal(String(tryParseVersion('1')), '1.0.0');
});

test('explain is empty when the version satisfies the constraint', () => {
  assert.deepEqual(parseConstraint('^1.2 || ^3').explain(parseVersion('3.1.0')), []);
  assert.deepEqual(parseConstraint('>=2 <3').explain(parseVersion('1.0.0')), ['1.0.0 is less than 2']);
});

test('hostile input is handled quickly', () => {
  const start = performance.now();
  for (const text of ['1'.repeat(1e6), `1.2.3-${'a.'.repeat(5e5)}`, `v${' '.repeat(1e6)}`]) {
    assert.throws(() => parseVersion(text), SemverError);
    assert.throws(() => parseConstraint(text), SemverError);
  }
  assert.equal(String(parseConstraint(`${' '.repeat(4000)}x`)), 'x');
  for (const text of [`${'>=1 '.repeat(1000)}y`, '1.x.'.repeat(1000), '1 - '.repeat(1000)]) {
    assert.throws(() => parseConstraint(text), SemverError);
  }
  assert.ok(performance.now() - start < 2000);
});
