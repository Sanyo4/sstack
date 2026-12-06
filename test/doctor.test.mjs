import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './helpers.mjs';
import { vendorCheck, nodeOk } from '../lib/cmd-doctor.mjs';

test('doctor: the vendored number check must match S Stack\'s copy; --vendor copies it', (t) => {
  const dir = tmp(t);
  const src = join(dir, 'src.mjs');
  const dst = join(dir, 'repo', '.sstack', 'number-collisions.mjs');
  assert.match(vendorCheck(src, dst, false).detail, /not there yet/);
  writeFileSync(src, 'export const v = 1;\n');
  assert.match(vendorCheck(src, dst, false).detail, /No vendored copy/);
  assert.equal(vendorCheck(src, dst, true).ok, true);
  assert.equal(vendorCheck(src, dst, false).ok, true);
  writeFileSync(src, 'export const v = 2;\n');
  const r = vendorCheck(src, dst, false);
  assert.equal(r.ok, false);
  assert.match(r.detail, /differs from S Stack's copy/);
});

test('doctor: Node 22.13 or later', () => {
  assert.equal(nodeOk('22.12.0'), false);
  assert.equal(nodeOk('22.13.0'), true);
  assert.equal(nodeOk('24.0.0'), true);
  assert.equal(nodeOk('21.9.0'), false);
});
