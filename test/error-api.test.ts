import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArgoError, isArgoError } from '../src/errors.ts';
import { isArgoError as fromRoot } from '../src/index.ts';

test('ArgoError matches by class and code', () => {
  assert.equal(fromRoot, isArgoError);
  const error: unknown = new ArgoError('NOT_FOUND', 'Missing application');
  assert.equal(isArgoError(error, 'ABORTED'), false);
  assert.equal(isArgoError(error, 'ABORTED', 'NOT_FOUND'), true);
  assert.ok(isArgoError(error, 'NOT_FOUND'));
  const actual: 'NOT_FOUND' = error.code;
  assert.equal(actual, 'NOT_FOUND');
  assert.ok(isArgoError(error));
  assert.equal(isArgoError({ code: 'NOT_FOUND' }), false);
  assert.equal(isArgoError(null), false);
});
