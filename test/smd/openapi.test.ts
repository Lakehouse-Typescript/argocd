import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { OracleAnswer } from '../../scripts/oracle.ts';
import { getArray, getString, type JsonObject } from '../../src/json/index.ts';
import { readSchema, TypeParser } from '../../src/smd/index.ts';
import { originalAnswers, Random, SEED } from '../support/conformance.ts';
import { clusterDocument, documentOf, ORACLE, randomSchema, WIDGET, widgetDocument } from './support.ts';

/** Asks the original for the kinds and types of each document. */
function originalTypes(
  name: string,
  documents: readonly string[],
): [kinds: OracleAnswer, schema: OracleAnswer][] {
  const calls = documents.flatMap((p) => [
    { op: 'openapi', p },
    { op: 'dumpSchema', p: null },
  ]);
  const answers = originalAnswers(name, calls, ORACLE);
  return documents.map((_, i) => [answers[2 * i]!, answers[2 * i + 1]!]);
}

function checkDocument(document: string, [kinds, schema]: [OracleAnswer, OracleAnswer]): void {
  let parser: TypeParser;
  try {
    parser = TypeParser.fromOpenApi(JSON.parse(document));
  } catch (error) {
    assert.equal((error as Error).message, kinds.error, document);
    return;
  }
  assert.equal(undefined, kinds.error, document);
  const expected = readSchema(schema.result);
  for (const [key, name] of Object.entries(kinds.result as Record<string, string>)) {
    const [group = '', version = '', kind = ''] = key.split('/');
    const gvk = { group, version, kind };
    assert.equal(parser.nameOf(gvk), name);
    const type = parser.typeOf(gvk);
    assert.ok(type);
    // All types are the same, not only that of the kind.
    for (const definition of getArray(schema.result, 'types')) {
      const ref = { namedType: getString(definition, 'name') };
      assert.deepEqual(
        type.schema.resolve(ref),
        expected.resolve(ref),
        `${ref.namedType} in ${document.slice(0, 2000)}`,
      );
    }
  }
}

describe('TypeParser', () => {
  it('reads the document of a cluster like the original', () => {
    const document = clusterDocument();
    const [answer] = originalTypes('smd/openapi-cluster', [document]);
    checkDocument(document, answer!);
    assert.equal(TypeParser.fromOpenApi(JSON.parse(document)).typeOf(WIDGET), undefined);
  });

  it('reads every form of definition like the original', () => {
    const string = { type: 'string' };
    const list = (extensions: JsonObject): JsonObject => ({ type: 'array', items: string, ...extensions });
    const forms: JsonObject[] = [
      ...[{}, { type: 'object' }, { properties: { a: string } }, { type: 'object', properties: {} }],
      ...[{ type: 'array' }, { type: 'array', items: {} }, { type: 'unknown' }, { type: ['string', 'null'] }],
      ...[{ type: ['string'] }, { type: 'object', additionalProperties: true }, { type: 'null' }],
      ...[
        { type: 'object', additionalProperties: false },
        { type: 'object', additionalProperties: string },
      ],
      ...[{ type: 'string', format: 'byte' }, { type: 'string', format: 'date-time' }, { type: 'boolean' }],
      ...[{ type: 'integer', format: 'int64' }, { type: 'number' }, { type: 'integer', default: 3 }],
      ...[{ $ref: '#/definitions/com.example.v1.Other' }, { $ref: '#/definitions/missing' }, { $ref: 'x' }],
      { $ref: '#/definitions/com.example.v1.Other', type: 'object' },
      { $ref: '#/definitions/com.example.v1.Other', properties: { a: string } },
      { $ref: '#/definitions/com.example.v1.Other', 'x-kubernetes-map-type': 'atomic' },
      { $ref: '#/definitions/com.example.v1.Other', 'x-kubernetes-map-type': 'granular', default: {} },
      { $ref: '#/definitions/com.example.v1.Other', 'x-kubernetes-map-type': 'x' },
      { $ref: '#/definitions/io.k8s.apimachinery.pkg.runtime.RawExtension' },
      { $ref: '#/definitions/io.k8s.apimachinery.pkg.api.resource.Quantity' },
      { $ref: '#/definitions/com.example.v1.Alias' },
      ...['atomic', 'granular', 'x', 1, null].map((type) => ({
        type: 'object',
        'x-kubernetes-map-type': type,
      })),
      ...['atomic', 'set', 'map', 'x', 1, null].map((type) => list({ 'x-kubernetes-list-type': type })),
      ...[['a', 'b'], ['a', 1], [], 'a'].map((keys) =>
        list({ 'x-kubernetes-list-type': 'map', 'x-kubernetes-list-map-keys': keys }),
      ),
      ...['merge', 'merge,retainKeys', 'retainKeys', 'replace', 1].map((strategy) =>
        list({ 'x-kubernetes-patch-strategy': strategy }),
      ),
      ...['a', 1].map((key) =>
        list({ 'x-kubernetes-patch-strategy': 'merge', 'x-kubernetes-patch-merge-key': key }),
      ),
      { 'x-kubernetes-int-or-string': true },
      { type: 'object', 'x-kubernetes-preserve-unknown-fields': true },
      {
        'x-kubernetes-preserve-unknown-fields': true,
        properties: { a: { type: 'object', properties: { b: string } } },
      },
      {
        'x-kubernetes-preserve-unknown-fields': true,
        properties: {
          list: { type: 'array', items: { type: 'object', properties: { b: string } } },
          map: { type: 'object', additionalProperties: { type: 'object', properties: { b: string } } },
          ref: { $ref: '#/definitions/com.example.v1.Other' },
          other: { type: 'object', 'x-kubernetes-preserve-unknown-fields': false, properties: { b: string } },
        },
      },
      ...['x', '', 0, false, null, { a: 1 }, [1]].map((value) => ({ ...string, default: value })),
      { type: 'object', properties: { a: { type: 'array' } } },
      {
        type: 'object',
        properties: {
          b: { type: 'object', 'x-kubernetes-map-type': 'x' },
          a: { type: 'array', items: { ...list({ 'x-kubernetes-list-type': 'x' }) } },
        },
      },
    ];
    const others = {
      'com.example.v1.Other': { type: 'object', properties: { a: string } },
      'com.example.v1.Alias': { $ref: '#/definitions/com.example.v1.Other' },
      'io.k8s.apimachinery.pkg.runtime.RawExtension': { type: 'object' },
      'io.k8s.apimachinery.pkg.api.resource.Quantity': string,
    };
    const documents = forms.flatMap((form) => {
      const nested = widgetDocument({ type: 'object', properties: { form } }).definitions as JsonObject;
      return [
        nested,
        { 'com.example.v1.Widget': { ...form, 'x-kubernetes-group-version-kind': [WIDGET] } },
      ].map((definitions) => JSON.stringify(documentOf({ ...definitions, ...others })));
    });
    const answers = originalTypes('smd/openapi-forms', documents);
    documents.forEach((document, i) => {
      checkDocument(document, answers[i]!);
    });
  });

  it('uses the first of several definitions of a kind', () => {
    const kinds = (...names: string[]): JsonObject => ({
      type: 'object',
      properties: { [names.join('')]: { type: 'string' } },
      'x-kubernetes-group-version-kind': names.map((kind) => ({ ...WIDGET, kind })),
    });
    const document = documentOf({
      b: kinds('B', 'C'),
      a: {
        ...kinds('A', 'B'),
        properties: { list: { type: 'array', items: {}, 'x-kubernetes-list-type': 'x' } },
      },
      Z: kinds('B'),
      c: kinds('C', 'D'),
      d: {
        ...kinds('', 'E'),
        'x-kubernetes-group-version-kind': ['x', { group: '' }, { ...WIDGET, kind: '' }],
      },
      e: { ...kinds(), 'x-kubernetes-group-version-kind': 'x' },
    });
    const text = JSON.stringify(document);
    const [answer] = originalTypes('smd/openapi-duplicates', [text]);
    checkDocument(text, answer!);
    const parser = TypeParser.fromOpenApi(document);
    assert.deepEqual(parser.duplicates, [
      { ...WIDGET, kind: 'B' },
      { ...WIDGET, kind: 'B' },
    ]);
  });

  it('reads random schemas of custom resources like the original', () => {
    const random = new Random(SEED);
    const documents = Array.from({ length: process.env.SEED ? 600 : 60 }, () =>
      JSON.stringify(widgetDocument(randomSchema(random))),
    );
    const answers = originalTypes('smd/openapi-random', documents);
    documents.forEach((document, i) => {
      checkDocument(document, answers[i]!);
    });
  });
});
