// Break-it round 1 on hub/builder-on-lead-branch (Gemini Neon seat): one test per finding, from the
// seat's own reproductions. Findings 1, 3, 4 and note 7 failed at 5dcd77b; 2 failed at 71cfc68.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setup } from './helpers.mjs';

const ZEROS = '0000000000000000000000000000000000000000';
const HUB = { T3CODE_THREAD_ID: 'HUB-THREAD' };
const LEAD = { T3CODE_THREAD_ID: 'LEAD-THREAD' };
const CHILD = { T3CODE_THREAD_ID: 'CHILD-THREAD' };
const RIVAL = { T3CODE_THREAD_ID: 'RIVAL-THREAD' };
function stacked(s, branch, from) {
  const p = join(s.base, `wt-${branch}`);
  s.git(['worktree', 'add', '-q', '-b', branch, p, from]);
  return p;
}
function push(s, cwd, branch, extraEnv = {}) {
  const sha = s.git(['rev-parse', 'HEAD'], cwd);
  return s.run(['check', '--push'], { cwd, extraEnv, input: `refs/heads/${branch} ${sha} refs/heads/${branch} ${ZEROS}\n` });
}

test('N1: role bypasses requireSelf after its first push (or take/claim)', (t) => {
  const s = setup(t);
  const h = s.worktree('feat-hub');
  assert.equal(s.run(['session', 'start', 'hub', '--hub'], { cwd: h, extraEnv: HUB }).code, 0);
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', h);
  s.commit('hub work', h);
  assert.equal(push(s, h, 'feat-hub', HUB).code, 0);

  const r = s.worktree('feat-rival');
  assert.equal(s.run(['session', 'start', 'rival'], { cwd: r, extraEnv: RIVAL }).code, 0);

  const b = stacked(s, 'feat-build', 'feat-hub');
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('builder work', b);

  // Before first push: requireSelf blocks the builder.
  const before = s.run(['session', 'pause'], { cwd: b, extraEnv: CHILD });
  assert.equal(before.code, 4, before.all);

  // Builder pushes once (or runs `take` / `claim`).
  const p = push(s, b, 'feat-build', CHILD);
  assert.equal(p.code, 0, p.all);

  // After that single push, the builder has full hub and session-self powers.
  const grant = s.run(['grant', 'client-page', '--to', 'rival', '--note', 'hub first'], { cwd: b, extraEnv: CHILD });
  const imp = s.run(['number', 'import', 'migration', '7', '--for', 'rival'], { cwd: b, extraEnv: CHILD });
  const pause = s.run(['session', 'pause'], { cwd: b, extraEnv: CHILD });
  const done = s.run(['session', 'done'], { cwd: b, extraEnv: CHILD });

  assert.equal(grant.code, 4, `expected grant refused (4), got ${grant.code}: ${grant.all}`);
  assert.equal(imp.code, 4, `expected number import refused (4), got ${imp.code}: ${imp.all}`);
  assert.equal(pause.code, 4, `expected session pause refused (4), got ${pause.code}: ${pause.all}`);
  assert.equal(done.code, 4, `expected session done refused (4), got ${done.code}: ${done.all}`);
});

test('N2: auto session with CHILD thread blocks adoption in claim, take, and pushing a new stacked branch', (t) => {
  const s = setup(t);
  // Lead starts on feat-lead (no commits yet)
  const l = s.worktree('feat-lead');
  assert.equal(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD }).code, 0);

  // Builder pushes feat-build before lead commits -> push check creates auto=1 session with thread CHILD-THREAD
  const b = stacked(s, 'feat-build', 'feat-lead');
  s.write('README.md', 'builder early\n', b);
  s.commit('builder early', b);
  assert.equal(push(s, b, 'feat-build', CHILD).code, 0);

  // Lead now commits client-page and pushes
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', l);
  s.commit('lead work', l);
  assert.equal(push(s, l, 'feat-lead', LEAD).code, 0);

  // Builder rebases feat-build onto feat-lead
  s.git(['rebase', '-q', 'feat-lead'], b);

  // 1) Builder runs claim client-page on feat-build (stacked on feat-lead)
  const claimRes = s.run(['claim', 'client-page'], { cwd: b, extraEnv: CHILD });
  // 2) Builder runs take migration on feat-build
  const takeRes = s.run(['take', 'migration'], { cwd: b, extraEnv: CHILD });
  const numOwner = s.sql("SELECT s.name, s.auto, n.branch FROM numbers n JOIN sessions s ON s.id = n.session_id WHERE n.kind = 'migration' AND n.n = 2")[0];

  // 3) Builder creates a fresh branch feat-build-2 stacked directly on feat-lead and pushes it
  const b2 = stacked(s, 'feat-build-2', 'feat-lead');
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b2);
  s.commit('builder2', b2);
  const push2 = push(s, b2, 'feat-build-2', CHILD);
  const owner2 = s.sql("SELECT s.name, s.auto FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = 'feat-build-2'")[0];

  assert.equal(claimRes.code, 0, `expected claim to act for lead (0), got ${claimRes.code}: ${claimRes.all}`);
  assert.equal(numOwner.name, 'lead', `expected migration 0002 owned by lead, got ${numOwner.name}`);
  assert.equal(push2.code, 0, `expected feat-build-2 push to pass as lead (0), got ${push2.code}: ${push2.all}`);
  assert.equal(owner2.name, 'lead', `expected feat-build-2 owned by lead, got ${owner2.name}`);
});

test('N3: explicit registered session (via T3CODE_THREAD_ID) pushing an auto branch stacked on lead is wrongly adopted into lead', (t) => {
  const s = setup(t);
  // Lead holds client-page on feat-lead
  const l = s.worktree('feat-lead');
  assert.equal(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD }).code, 0);
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', l);
  s.commit('lead work', l);
  assert.equal(push(s, l, 'feat-lead', LEAD).code, 0);

  // Branch feat-x was pushed once before rival started -> gets auto=1 session feat-x
  const x = s.worktree('feat-x');
  s.write('README.md', 'early\n', x);
  s.commit('early', x);
  assert.equal(push(s, x, 'feat-x').code, 0);

  // Rival is a registered session (e.g. started on main, or registered by hub with --thread RIVAL-THREAD)
  assert.equal(s.run(['session', 'start', 'rival'], { cwd: s.dir, extraEnv: RIVAL }).code, 0);

  // Rival rebases feat-x onto feat-lead, edits client-page, and pushes from its own thread (RIVAL-THREAD)
  s.git(['rebase', '-q', 'feat-lead'], x);
  s.write('app/clients/[id]/page.tsx', 'export default 9;\n', x);
  s.commit('rival edits client-page', x);

  const r = push(s, x, 'feat-x', RIVAL);
  const owner = s.sql("SELECT s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = 'feat-x'")[0]?.name;

  assert.equal(r.code, 3, `expected clash (3) for rival pushing client-page, got ${r.code}: ${r.all}`);
  assert.notEqual(owner, 'lead', `expected feat-x not adopted by lead, got owner=${owner}`);
});

test('N4: adoption in ownerOf and ensureBranch silently re-opens a merged auto branch', (t) => {
  const s = setup(t);
  const l = s.worktree('feat-lead');
  assert.equal(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD }).code, 0);
  s.write('README.md', 'lead\n', l);
  s.commit('lead', l);

  // Branch feat-old was pushed before stacking (auto=1), then its PR #12 merged
  const b1 = s.worktree('feat-old-push');
  s.write('README.md', 'old1\n', b1);
  s.commit('old1', b1);
  assert.equal(push(s, b1, 'feat-old-push').code, 0);
  s.gh({ 'list feat-old-push': [{ number: 12, state: 'MERGED', headRefName: 'feat-old-push' }] });
  assert.equal(s.run(['status']).code, 0);
  assert.equal(s.sql("SELECT state FROM branches WHERE branch = 'feat-old-push'")[0].state, 'merged');

  // Rebase feat-old-push onto feat-lead and push it again -> should refuse (exit 4: branch is merged)
  s.git(['reset', '--hard', 'feat-lead'], b1);
  s.write('pnpm-lock.yaml', 'lock: 9\n', b1);
  s.commit('new work on merged branch', b1);
  const pushRes = push(s, b1, 'feat-old-push', CHILD);
  const stateAfterPush = s.sql("SELECT b.state, s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = 'feat-old-push'")[0];

  // Second merged auto branch: test ensureBranch path via `sstack take migration`
  const b2 = s.worktree('feat-old-take');
  s.write('README.md', 'old2\n', b2);
  s.commit('old2', b2);
  assert.equal(push(s, b2, 'feat-old-take').code, 0);
  s.gh({ 'list feat-old-take': [{ number: 13, state: 'MERGED', headRefName: 'feat-old-take' }] });
  assert.equal(s.run(['status']).code, 0);
  assert.equal(s.sql("SELECT state FROM branches WHERE branch = 'feat-old-take'")[0].state, 'merged');

  s.git(['reset', '--hard', 'feat-lead'], b2);
  const takeRes = s.run(['take', 'migration'], { cwd: b2, extraEnv: CHILD });
  const stateAfterTake = s.sql("SELECT b.state, s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = 'feat-old-take'")[0];

  assert.equal(pushRes.code, 4, `expected merged branch push refused (4), got ${pushRes.code}: ${pushRes.all}`);
  assert.equal(takeRes.code, 4, `expected merged branch take refused (4), got ${takeRes.code}: ${takeRes.all}`);
});

test('N7: builder claims client-page, lead merges feat-build into feat-lead and deletes feat-build -> rival takes client-page', (t) => {
  const s = setup(t);
  const l = s.worktree('feat-lead');
  assert.equal(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD }).code, 0);
  s.write('README.md', 'lead plan\n', l);
  s.commit('lead plan', l);
  assert.equal(push(s, l, 'feat-lead', LEAD).code, 0);

  const b = stacked(s, 'feat-build', 'feat-lead');
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.commit('builder edits client-page', b);
  assert.equal(push(s, b, 'feat-build', CHILD).code, 0);

  s.git(['merge', '-q', '--no-edit', 'feat-build'], l);
  assert.equal(push(s, l, 'feat-lead', LEAD).code, 0);
  s.git(['worktree', 'remove', '--force', b]);
  s.git(['branch', '-D', 'feat-build']);

  const r = s.worktree('feat-rival');
  assert.equal(s.run(['session', 'start', 'rival'], { cwd: r, extraEnv: RIVAL }).code, 0);
  s.write('app/clients/[id]/page.tsx', 'export default 9;\n', r);
  s.commit('rival edits client-page', r);
  const rivalPush = push(s, r, 'feat-rival', RIVAL);
  assert.equal(rivalPush.code, 3, `expected rival push refused (3), got ${rivalPush.code}: ${rivalPush.all}`);
});
