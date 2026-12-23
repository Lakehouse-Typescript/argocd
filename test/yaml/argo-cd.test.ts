/**
 * Compares all YAML files of an Argo CD checkout, and changed copies of them, with the original:
 *
 *     ARGO_CD=/path/to/argo-cd SEED=7 node --test test/yaml/argo-cd.test.ts
 */
import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { stringifyJson } from '../../src/json/index.ts';
import { parseYaml, splitYaml } from '../../src/yaml/index.ts';
import { Random, SEED } from '../support/conformance.ts';
import { isWellFormed, mutate } from './generate.ts';
import { answersTo, assertLikeOriginal } from './support.ts';

const CHECKOUT = process.env.ARGO_CD;
const skip = CHECKOUT === undefined && 'needs ARGO_CD';

function readTexts(): string[] {
  return globSync('**/*.{yaml,yml}', { cwd: CHECKOUT ?? '.' })
    .map((name) => join(CHECKOUT ?? '.', name))
    .filter((file) => existsSync(file) && statSync(file).isFile())
    .map((file) => readFileSync(file, 'utf8'));
}

const parse = (text: string): string => stringifyJson(parseYaml(text));

test('all files', { skip }, () => {
  const texts = readTexts();
  assert.ok(texts.length > 2000);
  // In several parts, because the answers are large.
  for (let i = 0; i < texts.length; i += 500) {
    const part = texts.slice(i, i + 500);
    assertLikeOriginal(answersTo('yamlToJSON', part), 'yamlToJSON', part, parse);
    assertLikeOriginal(answersTo('splitYAML', part), 'splitYAML', part, splitYaml);
  }
});

test('changed files', { skip }, () => {
  const random = new Random(SEED);
  const sources = readTexts().filter((text) => text.length < 6000);
  const texts = Array.from({ length: 20_000 }, () => mutate(random, random.pick(sources)));
  const usable = texts.filter(isWellFormed);
  assertLikeOriginal(answersTo('yamlToJSON', usable), 'yamlToJSON', usable, parse);
});
