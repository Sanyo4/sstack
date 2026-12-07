// Break-it round 2 on the role-branch change. A registered session stacked on the lead's branch must
// not blur which session a builder made from the lead's branch works for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setup } from './helpers.mjs';

const ZEROS = '0000000000000000000000000000000000000000';
const ok = (r) => assert.equal(r.code, 0, r.all);
const holders = (s, area) => s.sql('SELECT s.name FROM claims c JOIN sessions s ON s.id = c.session_id WHERE c.area = ? AND c.released_at IS NULL ORDER BY c.id', area).map((r) => r.name);
const ownerOf = (s, branch) => s.sql('SELECT s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = ?', branch)[0]?.name;
function stacked(s, branch, from) { const path = join(s.base, `wt-${branch}`); s.git(['worktree', 'add', '-q', '-b', branch, path, from]); return path; }
const push = (s, cwd, branch, extraEnv) => {
  const sha = s.git(['rev-parse', 'HEAD'], cwd);
  return s.run(['check', '--push'], { cwd, extraEnv, input: `refs/heads/${branch} ${sha} refs/heads/${branch} ${ZEROS}\n` });
};
const LEAD = { T3CODE_THREAD_ID: 'LEAD-THREAD' };
const BETA = { T3CODE_THREAD_ID: 'BETA-THREAD' };
const CHILD = { T3CODE_THREAD_ID: 'CHILD-THREAD' };

function lead(s) {
  const l = s.worktree('feat-lead');
  ok(s.run(['session', 'start', 'lead'], { cwd: l, extraEnv: LEAD }));
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', l);
  s.commit('lead', l);
  ok(push(s, l, 'feat-lead', LEAD));
  return l;
}

for (const betaCommits of [true, false]) {
  test(`a builder made from the lead's branch is the lead's, with another session stacked on it (beta ${betaCommits ? 'has' : 'has no'} commit)`, (t) => {
    const s = setup(t);
    lead(s);
    const m = stacked(s, 'feat-beta', 'feat-lead');
    ok(s.run(['session', 'start', 'beta'], { cwd: m, extraEnv: BETA }));
    if (betaCommits) { s.write('README.md', 'beta\n', m); s.commit('beta', m); }
    const b = stacked(s, 'feat-build', 'feat-lead');
    s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
    s.commit('builder', b);
    ok(push(s, b, 'feat-build', CHILD));
    assert.equal(ownerOf(s, 'feat-build'), 'lead');
    assert.deepEqual(holders(s, 'client-page'), ['lead']);
  });
}
