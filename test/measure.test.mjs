// skills/prove/measure.mjs: the exit contract a runner relies on. Measuring a real page needs the
// measured repo's Playwright, so that is proved on a real page in the PR, not here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = new URL('../skills/prove/measure.mjs', import.meta.url).pathname;
const run = (args, cwd) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
const empty = () => mkdtempSync(join(tmpdir(), 'measure-'));

test('no URL, or a bad viewport, is a usage error: exit 1', () => {
  assert.equal(run([], empty()).status, 1);
  const r = run(['--url', 'https://example.test/', '--viewport', 'wide'], empty());
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--viewport must be WxH/);
});

test('outside a repo with Playwright it measures nothing: exit 2, and says why', () => {
  const r = run(['--url', 'https://example.test/'], empty());
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Playwright not found/);
  assert.equal(r.stdout, '');
});
