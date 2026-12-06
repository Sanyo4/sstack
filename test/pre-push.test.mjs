// templates/pre-push: fails a push only on exit 3 or 4. Off, missing, exit 2 and exit 1 pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, tmp, ROOT, BIN } from './helpers.mjs';

const HOOK = join(ROOT, 'templates', 'pre-push');

function hook(t, sstackBin) {
  const dir = tmp(t);
  const env = { ...process.env, HOME: dir };
  if (sstackBin === undefined) delete env.SSTACK_BIN; else env.SSTACK_BIN = sstackBin;
  return spawnSync('/bin/sh', [HOOK, 'origin', 'url'], { cwd: dir, env, input: '', encoding: 'utf8' });
}

function fakeBin(t, code) {
  const p = join(tmp(t), 'sstack');
  writeFileSync(p, `#!/bin/sh\nexit ${code}\n`);
  chmodSync(p, 0o755);
  return p;
}

test('the hook stays about 6 lines', () => {
  assert.ok(readFileSync(HOOK, 'utf8').trim().split('\n').length <= 6);
});

test('pre-push passes with SSTACK_BIN=/usr/bin/false (the off switch), quietly', (t) => {
  const r = hook(t, '/usr/bin/false');
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});

test('pre-push passes when the binary is missing', (t) => {
  assert.equal(hook(t, undefined).status, 0, 'no $HOME/.sstack/bin/sstack');
  assert.equal(hook(t, '/nonexistent/sstack').status, 0);
});

test('pre-push passes on exit 2 (no hub here) and on exit 1 with a warning', (t) => {
  assert.equal(hook(t, fakeBin(t, 2)).status, 0);
  const r = hook(t, fakeBin(t, 1));
  assert.equal(r.status, 0);
  assert.match(r.stderr, /push allowed/);
});

test('pre-push fails on exit 3 and on exit 4', (t) => {
  assert.equal(hook(t, fakeBin(t, 3)).status, 3);
  assert.equal(hook(t, fakeBin(t, 4)).status, 4);
});

test('a real git push through the installed hook is refused on a clash and allowed once it clears', (t) => {
  const s = setup(t, { init: false });
  const bare = join(s.base, 'origin.git');
  s.git(['init', '-q', '--bare', bare], s.base);
  s.git(['remote', 'add', 'origin', bare]);
  s.git(['push', '-q', 'origin', 'main']);
  assert.equal(s.run(['init']).code, 0);
  assert.match(s.run(['doctor', '--hook']).all, /ok +pre-push hook/);
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a }).code, 0);
  assert.equal(s.run(['session', 'start', 'beta'], { cwd: b }).code, 0);
  assert.equal(s.run(['claim', 'client-page'], { cwd: a }).code, 0);
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('beta edits the client page', b);
  const push = () => spawnSync('git', ['push', '-q', 'origin', 'feat-b'], { cwd: b, env: { ...s.env, SSTACK_BIN: BIN }, encoding: 'utf8' });
  let r = push();
  assert.notEqual(r.status, 0, 'the push went through a clash');
  assert.match(r.stderr, /client-page is held by alpha/);
  assert.equal(s.run(['release', 'client-page'], { cwd: a }).code, 0);
  r = push();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr + r.stdout, /A1 client-page: nobody held it, so beta holds it now/);
});
