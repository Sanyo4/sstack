import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, ROOT } from './helpers.mjs';
import { parseCheckSlots } from '../lib/slots.mjs';
import { COMMAND_NAMES } from '../lib/main.mjs';
import { globToRegex, formatNumber } from '../lib/util.mjs';

test('the Check slots line in the repo rules/AGENTS.md parses', () => {
  const text = readFileSync(join(ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const n = parseCheckSlots(text);
  assert.ok(Number.isInteger(n) && n >= 1, 'rules/AGENTS.md lost its `- Check slots: N.` line');
  assert.equal(parseCheckSlots('- Check slots: 3. At most this many.'), 3);
  assert.equal(parseCheckSlots('- Check slots: none'), null);
});

test('SSTACK_CHECK_SLOTS overrides the rules file and SSTACK_RULES moves it', async (t) => {
  const { checkSlots } = await import('../lib/slots.mjs');
  const s = setup(t, { init: false, slots: 4 });
  const saved = { ...process.env };
  t.after(() => { for (const k of ['SSTACK_RULES', 'SSTACK_CHECK_SLOTS', 'HOME']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  process.env.HOME = s.base; // never the real ~/.claude/CLAUDE.md
  process.env.SSTACK_RULES = s.rules;
  delete process.env.SSTACK_CHECK_SLOTS;
  assert.equal(checkSlots(), 4);
  process.env.SSTACK_CHECK_SLOTS = '2';
  assert.equal(checkSlots(), 2);
});

test('paths match as written: only * and ** are wildcards', () => {
  const re = globToRegex('app/clients/[id]/**');
  assert.ok(re.test('app/clients/[id]/page.tsx'));
  assert.ok(re.test('app/clients/[id]/a/b.tsx'));
  assert.ok(!re.test('app/clients/x/page.tsx'));
  assert.ok(globToRegex('src/*.ts').test('src/a.ts'));
  assert.ok(!globToRegex('src/*.ts').test('src/a/b.ts'));
  assert.equal(formatNumber('%04d', 159), '0159');
  assert.equal(formatNumber('D-%d', 452), 'D-452');
});

test('every command exits 2 with no state file, except init, which creates it', (t) => {
  const s = setup(t, { init: false });
  const argsFor = {
    'session start': ['x'], claim: ['client-page'], release: ['--all'], grant: ['client-page', '--to', 'x', '--note', 'n'],
    who: ['client-page'], take: ['migration'], 'number import': ['migration', '5', '--for', 'x'], 'number void': ['migration', '5'],
    'queue enter': ['--pr', '1'], 'queue wait': ['--pr', '1'], 'queue turn': ['--pr', '1'], 'queue done': ['--pr', '1'],
    'queue leave': ['--pr', '1'], 'queue order': ['--pr', '1', '--after', '2'], 'run-check': ['--', 'true'], check: ['--push'],
  };
  for (const name of COMMAND_NAMES.filter((n) => n !== 'init')) {
    const r = s.run([...name.split(' '), ...(argsFor[name] || [])]);
    assert.equal(r.code, 2, `${name}: ${r.all}`);
    assert.match(r.err, /No state file/);
  }
  assert.ok(!s.exists(join(s.stateDir, 'state.db')));
  const r = s.run(['init']);
  assert.equal(r.code, 0, r.all);
  assert.ok(s.exists(join(s.stateDir, 'state.db')));
  assert.match(r.out, /migration: highest on any ref 0001, next 0002/);
  assert.match(r.out, /decision: highest on any ref D-1, next D-2/);
});

test('a repo that is not set up exits 2', (t) => {
  const s = setup(t);
  const other = setup(t, { init: false });
  const r = s.run(['status'], { cwd: other.dir });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /not set up/);
});

test('every hub-only command refuses a non-lead', (t) => {
  const s = setup(t);
  const wt = s.worktree('feat');
  assert.equal(s.run(['session', 'start', 'worker', '--lead', 'lead-thread'], { cwd: wt }).code, 0);
  assert.equal(s.run(['session', 'start', 'other', '--thread', 'other-thread']).code, 0);
  assert.equal(s.run(['claim', 'client-page', '--session', 'worker'], { cwd: wt }).code, 0);
  s.prs({ 7: 'feat' });
  assert.equal(s.run(['queue', 'enter', '--pr', '7', '--session', 'worker'], { cwd: wt }).code, 0);
  const as = { extraEnv: { SSTACK_SESSION: 'other' } };
  const cases = [
    ['grant', 'client-page', '--to', 'worker', '--note', 'worker first'],
    ['release', 'client-page', '--session', 'worker', '--reason', 'looks dead'],
    ['number', 'import', 'migration', '40', '--for', 'worker'],
    ['queue', 'order', '--pr', '7', '--after', '6'],
    ['take', 'migration', '--for', 'worker'],
  ];
  for (const args of cases) {
    const r = s.run(args, as);
    assert.notEqual(r.code, 0, `${args.join(' ')} was allowed: ${r.all}`);
    assert.match(r.err, /hub only/, args.join(' '));
  }
  // Nothing changed.
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM claims WHERE released_at IS NULL")[0].c, 1);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM numbers WHERE source != 'seen'")[0].c, 0);
  assert.equal(s.sql('SELECT after_pr FROM queue')[0].after_pr, null);

  // The hub, and the worker's lead by thread, may.
  assert.equal(s.run(['session', 'start', 'hub', '--hub']).code, 0);
  const hub = { extraEnv: { SSTACK_SESSION: 'hub' } };
  for (const args of cases.slice(2)) assert.equal(s.run(args, hub).code, 0, args.join(' '));
  assert.equal(s.run(['session', 'start', 'lead', '--thread', 'lead-thread']).code, 0);
  const lead = { extraEnv: { SSTACK_SESSION: 'lead' } };
  assert.equal(s.run(cases[0], lead).code, 0);
  assert.equal(s.run(cases[1], lead).code, 0);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM events WHERE command = 'release'")[0].c, 1);
});

test('take prints the formatted number and session done voids unused ones', (t) => {
  const s = setup(t);
  assert.equal(s.run(['session', 'start', 'a']).code, 0);
  assert.equal(s.run(['take', 'decision', '--session', 'a']).out.trim(), 'D-2');
  assert.equal(s.run(['take', 'migration', '--session', 'a']).out.trim(), '0002');
  const j = JSON.parse(s.run(['take', 'migration', '--session', 'a', '--json']).out);
  assert.equal(j.printed, '0003');
  assert.equal(s.run(['session', 'done', '--session', 'a']).code, 0);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM numbers WHERE state = 'void'")[0].c, 3);
});

test('a write with no identity exits 1 and names session start', (t) => {
  const s = setup(t);
  const r = s.run(['take', 'migration']);
  assert.equal(r.code, 1);
  assert.match(r.err, /session start/);
});

test('check: N1 a number not taken, N2 a number on another branch, A1 one area, A2 many area', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  const b = s.worktree('feat-b');
  assert.equal(s.run(['session', 'start', 'alpha'], { cwd: a }).code, 0);
  assert.equal(s.run(['session', 'start', 'beta'], { cwd: b }).code, 0);

  // alpha takes 0002 and uses it; it also edits the client page (nobody holds it) and the lockfile.
  assert.equal(s.run(['take', 'migration'], { cwd: a }).out.trim(), '0002');
  s.write('db/0002_alpha.sql', 'select 2;\n', a);
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', a);
  s.write('pnpm-lock.yaml', 'lock: a\n', a);
  s.write('shared.txt', 'a\n', a);
  s.commit('alpha', a);
  let r = s.run(['check'], { cwd: a });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /A1 client-page: nobody held it, so alpha holds it now/);

  // beta uses 0002 by hand (not taken), edits the client page and the lockfile.
  s.write('db/0002_beta.sql', 'select 3;\n', b);
  s.write('app/clients/[id]/page.tsx', 'export default 3;\n', b);
  s.write('pnpm-lock.yaml', 'lock: b\n', b);
  s.write('shared.txt', 'b\n', b);
  s.commit('beta', b);
  r = s.run(['check'], { cwd: b });
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /N1 0002 is not yours\. The tool gave it to alpha\. Run `sstack take migration` and rename your 0002_beta\.sql\./);
  assert.match(r.err, /N2 0002 is also added by branch feat-a \(alpha\) as 0002_alpha\.sql/);
  assert.match(r.err, /A1 client-page is held by alpha/);
  assert.match(r.err, /A2 lockfile: also held by alpha\. Regenerate with pnpm install\./);
  assert.match(r.err, /Overlap: .*shared\.txt \(also feat-a\)/);

  // A push check on stdin reads the pushed branch, not the current one.
  const sha = s.git(['rev-parse', 'feat-a']);
  r = s.run(['check', '--push'], { input: `refs/heads/feat-a ${sha} refs/heads/feat-a 0000000000000000000000000000000000000000\n` });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /N2 0002 is also added by branch feat-b \(beta\) as 0002_beta\.sql\. You hold it in the ledger/);

  // An unknown branch is registered under a session named after it.
  const c = s.worktree('feat-c');
  s.write('x.txt', 'x\n', c);
  s.commit('c', c);
  r = s.run(['check'], { cwd: c });
  assert.equal(r.code, 0, r.all);
  assert.equal(s.sql("SELECT s.name FROM branches b JOIN sessions s ON s.id = b.session_id WHERE b.branch = 'feat-c'")[0].name, 'feat-c');
});

test('who, status and catchup read the state', (t) => {
  const s = setup(t);
  const a = s.worktree('feat-a');
  assert.equal(s.run(['session', 'start', 'alpha', '--thread', 'thr-a'], { cwd: a }).code, 0);
  s.write('app/clients/[id]/page.tsx', 'export default 2;\n', a);
  s.commit('alpha', a);
  assert.equal(s.run(['claim', 'app/clients/[id]/page.tsx', '--note', 'one panel'], { cwd: a }).code, 0);
  let r = s.run(['who', 'client-page']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /client-page: alpha {2}branch feat-a/);
  assert.match(r.out, /feat-a {2}alpha/);
  r = s.run(['status', '--md']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /\| client-page \| one \| alpha \| feat-a \|/);
  // main moves on and touches the client page: catchup on feat-a names it.
  s.write('app/clients/[id]/page.tsx', 'export default 9;\n');
  s.commit('Merge pull request #12 from x/y');
  r = s.run(['catchup'], { cwd: a });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /#12/);
  assert.match(r.out, /areas: client-page/);
});

test('doctor names each failure and --vendor, --hook fix them where they can', (t) => {
  const s = setup(t);
  const r = s.run(['doctor']);
  assert.equal(r.code, 4, r.all);
  assert.match(r.err, /ok +node/);
  assert.match(r.err, /ok +schema: version 2/);
  assert.match(r.err, /FAIL +pre-push hook: Not installed\. Run `sstack doctor --hook`/);
  assert.match(r.err, /number check/);
  const h = s.run(['doctor', '--hook']);
  assert.match(h.all, /ok +pre-push hook/);
  // legacyLock in repo data is shown when set.
  s.write('.sstack/shared.json', JSON.stringify({ ...JSON.parse(readFileSync(join(s.dir, '.sstack/shared.json'), 'utf8')), check: { command: 'true', legacyLock: join(s.base, 'lock') } }));
  s.commit('legacy lock');
  assert.match(s.run(['doctor']).all, /legacy lock: run-check also holds the mkdir lock/);
});
