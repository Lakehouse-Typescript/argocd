import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { diffResource } from '../../src/diff/index.ts';
import { isArgoError } from '../../src/errors.ts';
import { cloneJson, type JsonObject, stringifyJson } from '../../src/json/index.ts';
import { canonicalQuantity } from '../../src/kube/quantity.ts';
import { applyStrategicPatch, createThreeWayStrategicPatch } from '../../src/kube/strategic-merge.ts';
import {
  builtInKinds,
  canonicalize,
  decodeStruct,
  structForObject,
  withDefaults,
} from '../../src/kube/typed.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { differences } from '../support/differences.ts';
import { mutate, randomObject } from '../support/kube-generator.ts';

/** Kinds that people deploy; the others get fewer cases. */
const POPULAR =
  /^(v1|apps\/v1|batch\/v1|autoscaling\/v2|networking.k8s.io\/v1|policy\/v1|rbac.authorization.k8s.io\/v1)$/;

/**
 * Alpha versions are off in clusters by default. Defaults of a v1beta1 CertificateSigningRequest depend on the
 * certificate request in it, nodes are not deployed, and test/diff has the cases for Endpoints.
 */
const SKIPPED = /alpha|(List|Options)$|^certificates.*beta|^v1\/(Node|Endpoints)$/;

const random = new Random(SEED);
const objects = builtInKinds()
  .filter(([version, kind]) => !SKIPPED.test(`${version}/${kind}`))
  .flatMap(([apiVersion, kind]) =>
    Array.from({ length: POPULAR.test(apiVersion) ? 20 : 3 }, () => randomObject(random, apiVersion, kind)),
  );

function report(wrong: string[], total: number): void {
  assert.equal(
    wrong.length,
    0,
    `${wrong.length} of ${total} differ, first:\n${wrong.slice(0, 3).join('\n\n')}`,
  );
}

describe('built-in types', () => {
  it('prints quantities like Kubernetes', () => {
    const texts =
      `0 1 1000m 100m 1500m 0.5 .5 5. 1Gi 1024Mi 1536Mi 1.5Gi 0.5Gi 1Ki 1023 1024 1024Ki 100M 1000k 1e3 1E3 1.5e3 1e-3 12e6 1n 1u 1500u
      0.1234567891 -1 -1500m +5 1Ei 9223372036854775807 1P 0.0001 1.0 1.10 010 1Mi 2048Ki 3.14159 100Gi 0Gi 0.001Ki 1e30 123456789123456789123456`
        .split(/\s+/)
        .filter(Boolean);
    const answers = originalAnswers(
      'kube/quantity',
      texts.map((p) => ({ op: 'quantity', p })),
    );
    const got = texts.map((text) => [text, canonicalQuantity(text)]);
    const want = texts.map((text, i) => [text, (answers[i]!.result as { s: string }).s]);
    assert.deepEqual(got, want);
    for (const bad of ['', 'x', '1 Gi', '1gi', '1.2.3', '--1', '1e', 'Gi'])
      assert.throws(() => canonicalQuantity(bad));
  });

  it(`canonicalizes ${objects.length} random objects like Go`, () => {
    const answers = originalAnswers(
      'kube/canonicalize',
      objects.map((p) => ({ op: 'remarshal', p })),
    );
    const wrong = objects.flatMap((object, i) => {
      const found = differences(canonicalize(object), answers[i]!.result);
      return found.length === 0 ? [] : [`${object.apiVersion}/${object.kind}\n${found.join('\n')}`];
    });
    report(wrong, objects.length);
  });

  it('applies the same defaults as the API server', () => {
    const answers = originalAnswers(
      'kube/defaults',
      objects.map((p) => ({ op: 'defaults', p })),
    );
    const wrong = objects.flatMap((object, i) => {
      const { before, after } = answers[i]!.result as { before: JsonObject; after: JsonObject };
      const struct = structForObject(before)!;
      const found = differences(withDefaults(decodeStruct(before, struct)!, struct), after);
      return found.length === 0 ? [] : [`${object.apiVersion}/${object.kind}\n${found.join('\n')}`];
    });
    report(wrong, objects.length);
  });

  const triples = objects.map((object) => {
    const other = randomObject(random, object.apiVersion as string, object.kind as string);
    const modified = mutate(random, object, other);
    const current = mutate(
      random,
      random.chance(0.5) ? object : modified,
      randomObject(random, object.apiVersion as string, object.kind as string),
    );
    return { original: object, modified, current };
  });

  it('creates and applies the same strategic merge patches', () => {
    const answers = originalAnswers(
      'kube/three-way',
      triples.map((p) => ({ op: 'threeWay', p })),
    );
    let compared = 0;
    const wrong = triples.flatMap(({ original, modified, current }, i) => {
      const options = { strict: true };
      if (answers[i]!.error !== undefined) {
        try {
          applyStrategicPatch(
            current,
            createThreeWayStrategicPatch(original, modified, current, options),
            options,
          );
          return [`${original.apiVersion}/${original.kind} should fail: ${answers[i]!.error}`];
        } catch (error) {
          assert.ok(isArgoError(error, 'INVALID_ARGUMENT'));
          return [];
        }
      }
      compared++;
      const want = answers[i]!.result as { patch: JsonObject; result: JsonObject };
      const patch = createThreeWayStrategicPatch(original, modified, current, options);
      const found = [
        ...differences(patch, want.patch, 'patch'),
        ...differences(applyStrategicPatch(current, patch, options), want.result, 'result'),
      ];
      return found.length === 0 ? [] : [`${original.apiVersion}/${original.kind}\n${found.join('\n')}`];
    });
    assert.ok(compared > triples.length * 0.8, `only ${compared} comparable cases`);
    report(wrong, compared);
  });

  it('does not change its arguments', () => {
    for (const { original, modified, current } of triples.slice(0, 200)) {
      const copy = cloneJson({ original, modified, current });
      try {
        applyStrategicPatch(current, createThreeWayStrategicPatch(original, modified, current));
        diffResource(modified, current);
      } catch (error) {
        assert.ok(isArgoError(error, 'INVALID_ARGUMENT')); // Lists without merge keys.
      }
      assert.ok(isDeepStrictEqual({ original, modified, current }, copy));
    }
  });

  it('gives the same diff verdict and prediction', () => {
    const cases = triples.map(({ original, modified, current }, i) => {
      if (i % 3 === 0) return { config: modified, live: current };
      const annotation = { 'kubectl.kubernetes.io/last-applied-configuration': stringifyJson(original) };
      return {
        config: i % 3 === 1 ? original : modified,
        live: { ...current, metadata: { ...(current.metadata as object), annotations: annotation } },
      };
    });
    const answers = originalAnswers(
      'kube/diff',
      cases.map((p) => ({ op: 'diff', p })),
    );
    let compared = 0;
    const wrong = cases.flatMap(({ config, live }, i) => {
      if (answers[i]!.error !== undefined) return [];
      compared++;
      const want = answers[i]!.result as {
        modified: boolean;
        normalizedLive: JsonObject;
        predictedLive: JsonObject;
      };
      const got = diffResource(config, live as JsonObject);
      const found = [
        ...(got.modified === want.modified ? [] : [`modified: got ${got.modified}`]),
        ...differences(got.predictedLive, want.predictedLive, 'predicted'),
        ...differences(got.normalizedLive, want.normalizedLive, 'live'),
      ];
      return found.length === 0 ? [] : [`#${i} ${config.apiVersion}/${config.kind}\n${found.join('\n')}`];
    });
    assert.ok(compared > cases.length * 0.8, `only ${compared} comparable cases`);
    report(wrong, compared);
  });
});
