import assert from 'node:assert/strict';
import test from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { ARGO_CD_VERSION, SERVER_VERSION, VERSION } from '../src/version.ts';

test('server reports the package version alongside Argo CD compatibility', () => {
  assert.equal(VERSION, pkg.version);
  assert.equal(SERVER_VERSION, `v${ARGO_CD_VERSION}+argocd.${pkg.version}`);
});
