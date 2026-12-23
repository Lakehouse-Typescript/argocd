/** Compares random documents with the original. `SEED=7` generates others and asks the oracle. */
import { test } from 'node:test';
import { stringifyJson } from '../../src/json/index.ts';
import { parseYaml } from '../../src/yaml/index.ts';
import { Random, SEED } from '../support/conformance.ts';
import { isWellFormed, lengthen, mutate, randomAliases, randomDocument, randomTree } from './generate.ts';
import { SAMPLES } from './samples.ts';
import { answersTo, assertLikeOriginal } from './support.ts';

const COUNT = 3000;

const GENERATORS: Record<string, (random: Random) => string> = {
  fragments: randomDocument,
  trees: randomTree,
  'changed trees': (random) => mutate(random, randomTree(random)),
  'changed samples': (random) => mutate(random, random.pick(SAMPLES)),
  aliases: randomAliases,
  // Characters with two UTF-16 units, which count as one in go-yaml.
  'wide characters': (random) =>
    mutate(
      random,
      randomTree(random).replace(/[a-z]/g, (char) => (random.chance(0.4) ? '😀' : char)),
    ),
  // go-yaml reads its input in chunks, which shows when a character is not allowed.
  'long texts': (random) => lengthen(random, random.pick([randomDocument, randomTree])(random)),
};

// When several keys have no form in JSON, it depends on the random order of maps in Go which one is reported.
const isOtherKey = (actual: string, expected: string): boolean =>
  [actual, expected].every((outcome) => outcome.startsWith('error: unsupported map key of type: '));

for (const [name, generate] of Object.entries(GENERATORS)) {
  test(`random ${name}`, () => {
    const random = new Random(SEED);
    const texts = Array.from({ length: COUNT }, () => generate(random)).filter(isWellFormed);
    const answers = answersTo('yamlToJSON', texts, `yaml/random-${name.replace(' ', '-')}`);
    assertLikeOriginal(answers, 'yamlToJSON', texts, (text) => stringifyJson(parseYaml(text)), isOtherKey);
  });
}
