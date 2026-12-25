// The scan behind take, status, init and check: which numbers are in use on any ref.
// What it costs is counted in git processes, never in time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA, setup } from './helpers.mjs';
import { highestOnAnyRef, numbersAt, numbersAtEach } from '../lib/git.mjs';

const REAL_GIT = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
const DIR = { dir: 'db', file: '^(\\d{4})_' };
const FILE = { path: 'DECISIONS.md', line: '^### D-(\\d+[a-z]?) ·' };

// A `git` first on PATH that logs each call; a call with `fail` as an argument exits 1 instead.
function gitShim(s, fail = 'no-such-argument') {
  const bin = join(s.base, 'bin');
  const log = join(s.base, 'git.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nfor a in "$@"; do [ "$a" = '${fail}' ] && exit 1; done\nexec '${REAL_GIT}' "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const calls = (args, opts = {}) => {
    writeFileSync(log, '');
    const r = s.run(args, { ...opts, extraEnv: { PATH: `${bin}:${process.env.PATH}` } });
    return { ...r, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  };
  return calls;
}

// Branches with a commit each: every third adds a migration, every third a decision.
function branches(s, from, to) {
  for (let i = from; i < to; i++) {
    s.git(['checkout', '-q', '-b', `b${i}`, 'main']);
    if (i % 3 === 0) s.write(`db/${String(i + 10).padStart(4, '0')}_b.sql`, '');
    if (i % 3 === 1) s.write('DECISIONS.md', `# Decisions\n\n### D-1 · first\n### D-${i + 10} · b${i}\n`);
    s.write('other.txt', `${i}`);
    s.commit(`b${i}`);
  }
  s.git(['checkout', '-q', 'main']);
}

test('take and status start the same number of git processes for 4 refs as for 13', (t) => {
  const s = setup(t);
  const run = gitShim(s);
  assert.equal(s.run(['session', 'start', 'a']).code, 0);
  branches(s, 0, 3);
  const few = ['migration', 'decision'].map((k) => run(['take', k, '--session', 'a']));
  const fewStatus = run(['status']);
  branches(s, 3, 12);
  const many = ['migration', 'decision'].map((k) => run(['take', k, '--session', 'a']));
  const manyStatus = run(['status']);
  assert.deepEqual(few.map((r) => r.out.trim()), ['0011', 'D-12']);
  assert.deepEqual(many.map((r) => r.out.trim()), ['0020', 'D-21']);
  assert.deepEqual(many.map((r) => r.calls.length), few.map((r) => r.calls.length));
  assert.equal(manyStatus.calls.length, fewStatus.calls.length);
});

test('check reads the numbers of 7 open branches in as many git processes as of 2', (t) => {
  const s = setup(t);
  const run = gitShim(s);
  assert.equal(s.run(['session', 'start', 'lead', '--hub']).code, 0);
  branches(s, 0, 8);
  const open = (i) => { s.git(['checkout', '-q', `b${i}`]); assert.equal(s.run(['session', 'start', `s${i}`]).code, 0); };
  const reads = () => {
    s.git(['checkout', '-q', 'b0']);
    const r = run(['check']);
    assert.match(r.err, /N1 0010 \(0010_b\.sql\) was never taken/);
    return r.calls.filter((c) => /^(cat-file|ls-tree|show \S+:(?!\.sstack))/.test(c)).length;
  };
  for (let i = 0; i < 3; i++) open(i);
  const few = reads();
  for (let i = 3; i < 8; i++) open(i);
  assert.equal(reads(), few);
});

test('the highest number and its label, whatever the ref, the path and the names look like', (t) => {
  const s = setup(t, { init: false });
  s.git(['checkout', '-q', '-b', 'a']);
  for (const f of ['0002_x.sql', '0002_y.sql', '0011_a b.sql', '0012_é.sql', '0050_dir/x', 'sub/0099_deep.sql']) s.write(`db/${f}`, '');
  s.write('DECISIONS.md', '### D-2 · two\r\n### D-2 · again\n### D-7b · é, no newline at the end');
  s.write('décisions/0021_a.sql', '');
  s.commit('a');
  s.git(['tag', '-a', 'v1', '-m', 'a tag object']);
  s.git(['tag', 'a-blob', s.git(['rev-parse', 'a:README.md'])]);
  s.git(['checkout', '-q', 'main']);
  s.git(['branch', '-D', 'a']); // only the tag object leads there now
  const top = (kind, cwd = s.dir) => highestOnAnyRef(cwd, kind);

  assert.deepEqual(top(DIR), { n: 50, label: '0050_dir' });
  for (const dir of ['db/', './db', 'db//']) assert.deepEqual(top({ ...DIR, dir }), { n: 50, label: '0050_dir' });
  assert.deepEqual(top(DIR, join(s.dir, 'app')), { n: 50, label: '0050_dir' }); // the dir is the repo's, wherever the caller stands
  assert.deepEqual(top({ ...DIR, dir: 'db/sub' }), { n: 99, label: '0099_deep.sql' });
  assert.deepEqual(top({ ...DIR, dir: 'décisions' }), { n: 21, label: '0021_a.sql' });
  assert.deepEqual(top({ dir: 'db', file: '^(\\d+)_\\W+\\.sql$' }), { n: 12, label: '0012_é.sql' }); // the name as it is, not as git quotes it
  for (const form of ['NFC', 'NFD']) assert.deepEqual(top({ ...DIR, dir: 'décisions'.normalize(form) }), { n: 21, label: '0021_a.sql' });
  assert.deepEqual(top({ ...FILE, path: './DECISIONS.md' }, join(s.dir, 'app')), { n: 7, label: '### D-7b · é, no newline at the end' });
  assert.equal(top({ ...DIR, dir: 'README.md' }), null);
  assert.equal(top({ ...DIR, dir: 'nope' }), null);
  assert.equal(top({ ...DIR, dir: 'README.md/sub' }), null);
  assert.equal(top({ dir: 'DECISIONS.md', file: FILE.line }), null); // a file where the folder should be, whatever is in it
  assert.deepEqual(top({ dir: '.', file: '^(p)' }).label, 'pnpm-lock.yaml');
  assert.deepEqual(top(FILE), { n: 7, label: '### D-7b · é, no newline at the end' });
  assert.equal(top({ ...FILE, path: 'DECISIONS.md/' }).n, 7);
  for (const dir of ['', '/db', ':/db', '../db']) assert.throws(() => top({ ...DIR, dir }), /must be a path from the repo's top folder/);
  assert.deepEqual(top({ path: 'db', line: '^(\\d+)_' }), { n: 50, label: '0050_dir' });

  assert.deepEqual([...numbersAt(s.dir, 'v1', FILE)], [[2, ['### D-2 · two', '### D-2 · again']], [7, ['### D-7b · é, no newline at the end']]]);
  assert.deepEqual(numbersAt(s.dir, 'v1', DIR).get(2), ['0002_x.sql', '0002_y.sql']);
  assert.deepEqual(numbersAt(s.dir, 'v1', DIR).get(11), ['0011_a b.sql']);
  const same = s.git(['rev-parse', 'main']);
  const each = numbersAtEach(s.dir, ['main', 'v1', 'no-such-ref', same, 'a-blob'], DIR);
  assert.deepEqual([...each].map(([ref, found]) => [ref, found.size]), [['main', 1], ['v1', 5], ['no-such-ref', 0], [same, 1], ['a-blob', 0]]);
});

// A commit on `ref`, on top of main, with `dir` holding main's migration and one file of this name (bytes).
function commitName(s, ref, name, content, dir) {
  const folder = dir.replace(/^\.\/|\/$/g, '').normalize('NFC');
  const raw = (args, input) => spawnSync(REAL_GIT, args, { cwd: s.dir, env: s.env, input }).stdout.toString().trim();
  const entry = (mode, type, oid, bytes) => Buffer.concat([Buffer.from(`${mode} ${type} ${oid}\t`), Buffer.from(bytes), Buffer.from([0])]);
  const db = raw(['mktree', '-z'], Buffer.concat([entry('100644', 'blob', s.git(['rev-parse', 'main:db/0001_init.sql']), '0001_init.sql'),
    entry('100644', 'blob', raw(['hash-object', '-w', '--stdin'], content), name)]));
  const rest = s.git(['ls-tree', 'main']).split('\n').filter((l) => !l.endsWith('\tdb'));
  const tree = raw(['mktree', '-z'], `${rest.join('\0')}\x00040000 tree ${db}\t${folder}\0`);
  return s.git(['commit-tree', tree, '-p', 'main', '-m', ref]);
}

test('check tells names apart by their bytes, and finds a conflict however the folder and the name are written', (t) => {
  const latin1 = (byte) => Buffer.from([...Buffer.from('0002_caf'), byte, ...Buffer.from('.sql')]);
  for (const [onMain, onFeat, taken, says, dir = 'db'] of [
    [latin1(0xe9), latin1(0xe8), true, 'N2 0002 is already on main as 0002_caf\\351.sql.'],
    ['0002_café.sql', '0002_café.sql', false, 'N1 0002 (0002_café.sql) was never taken'],
    ['0002_é.sql'.normalize('NFD'), '0002_é.sql'.normalize('NFD'), false, `N1 0002 (${'0002_é.sql'.normalize('NFD')}) was never taken`],
    ['0002_a.sql', '0002_a.sql', false, 'N1 0002 (0002_a.sql) was never taken', './db/'],
    [latin1(0xe9), latin1(0xe9), false, 'N1 0002 (0002_caf\\351.sql) was never taken', 'dé'.normalize('NFD')],
  ]) {
    const s = setup(t, { data: { ...DATA, numbers: { migration: { ...DIR, dir, print: '%04d' } } } });
    s.git(['checkout', '-q', '-b', 'feat']);
    assert.equal(s.run(['session', 'start', 'a']).code, 0);
    if (taken) assert.equal(s.run(['take', 'migration']).out.trim(), '0002');
    const [main, feat] = [commitName(s, 'main', onMain, 'one', dir), commitName(s, 'feat', onFeat, 'two', dir)];
    s.git(['update-ref', 'refs/heads/main', main]);
    s.git(['update-ref', 'refs/heads/feat', feat]);
    for (const cwd of [s.dir, join(s.dir, 'app')]) {
      const r = s.run(['check'], { cwd });
      assert.equal(r.code, 4, r.all);
      assert.ok(r.err.includes(says), r.err);
    }
  }
});

test('take gives out no number when git cannot say which are in use', (t) => {
  const s = setup(t);
  assert.equal(s.run(['session', 'start', 'a']).code, 0);
  const held = () => s.sql("SELECT kind, n FROM numbers WHERE state = 'held'");
  for (const [fail, kind] of [['for-each-ref', 'migration'], ['--batch-check', 'migration'], ['--batch', 'decision'], ['--batch', 'migration']]) {
    const r = gitShim(s, fail)(['take', kind, '--session', 'a']);
    assert.equal(r.code, 1, `${fail}: ${r.all}`);
    assert.match(r.err, new RegExp(`git ${fail === 'for-each-ref' ? fail : 'cat-file'} .*failed`));
  }
  assert.deepEqual(held(), []);
});

test('a ref with a missing object is skipped, a file git cannot read or a repo with no readable ref is an error', (t) => {
  const s = setup(t, { init: false });
  const object = (name) => { const oid = s.git(['rev-parse', name]); return join(s.dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2)); };
  writeFileSync(join(s.dir, '.git', 'refs', 'heads', 'aaa'), `${'1'.repeat(40)}\n`);
  assert.deepEqual(highestOnAnyRef(s.dir, FILE), { n: 1, label: '### D-1 · first' });

  s.git(['checkout', '-q', '-b', 'cut']);
  s.write('DECISIONS.md', '### D-9 · cut short on disk\n'.repeat(200));
  s.commit('cut');
  const blob = object('cut:DECISIONS.md');
  const whole = readFileSync(blob);
  chmodSync(blob, 0o644);
  writeFileSync(blob, whole.subarray(0, whole.length - 20));
  assert.throws(() => highestOnAnyRef(s.dir, FILE), /git cat-file --batch .*failed/);

  for (const ref of ['main', 'cut']) rmSync(object(ref), { force: true });
  assert.throws(() => highestOnAnyRef(s.dir, FILE), /git can read no ref in this repo/);
});

// The file of a loose object, made writable.
function objectFile(s, oid) {
  const file = join(s.dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  chmodSync(file, 0o644);
  return file;
}

test('one damaged branch costs status one line, and hides no clash from a push', (t) => {
  const s = setup(t);
  const open = (branch, files) => {
    s.git(['checkout', '-q', '-b', branch, 'main']);
    for (const [f, text] of files) s.write(f, text);
    s.commit(branch);
    assert.equal(s.run(['session', 'start', `s-${branch}`]).code, 0);
  };
  open('mate', [['db/0005_mate.sql', '']]);
  open('other', [['db/0002_other.sql', '']]);
  open('mine', [['db/0002_mine.sql', '']]);
  const sha = s.git(['rev-parse', 'mine']);
  const push = () => s.run(['check', '--push'], { input: `refs/heads/mine ${sha} refs/heads/mine ${'0'.repeat(40)}\n` });
  const whole = [push(), s.run(['status'])];
  rmSync(objectFile(s, s.git(['rev-parse', 'mate:db'])));

  const r = push();
  assert.equal(r.code, 4, r.all);
  for (const line of whole[0].err.trim().split('\n')) assert.ok(r.err.includes(line), `${line}\n---\n${r.err}`);
  assert.match(r.err, /N1 0002 \(0002_mine\.sql\) was never taken/);
  assert.match(r.err, /N2 0002 is also added by branch other/);
  assert.match(r.err, /N2 no migration was compared with branch mate \(s-mate\): git cannot open db on mate/);
  const st = s.run(['status']);
  assert.equal(st.code, 0, st.all);
  assert.match(st.out, /next migration: not known\. git cannot open db on mate/);
  assert.match(st.out, /next decision: D-2/);
  assert.equal(st.out.split('\n').length, whole[1].out.split('\n').length);

  // The pushed branch itself: nothing is known about its numbers, so the push stops.
  rmSync(objectFile(s, s.git(['rev-parse', 'mine:db'])));
  const own = push();
  assert.equal(own.code, 4, own.all);
  assert.match(own.err, /N1 the migration numbers of mine cannot be checked: git cannot open db/);
});

test('a legal push passes with a note when another branch cannot be read', (t) => {
  const s = setup(t);
  s.git(['checkout', '-q', '-b', 'mate']);
  s.write('db/0005_mate.sql', '');
  s.commit('mate');
  assert.equal(s.run(['session', 'start', 's-mate']).code, 0);
  s.git(['checkout', '-q', '-b', 'mine', 'main']);
  assert.equal(s.run(['session', 'start', 's-mine']).code, 0);
  const n = s.run(['take', 'migration']).out.trim();
  s.write(`db/${n}_mine.sql`, '');
  s.commit('mine');
  rmSync(objectFile(s, s.git(['rev-parse', 'mate:db'])));
  const r = s.run(['check']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /N2 no migration was compared with branch mate/);
});

test('a folder or file that a readable ref lists and git cannot open is an error, never "no numbers"', (t) => {
  for (const damage of [(file) => rmSync(file), (file) => writeFileSync(file, '')]) {
    for (const [name, kind] of [['mate:db', 'migration'], ['mate:db/sub', 'nested'], ['mate:DECISIONS.md', 'decision'], ['mate^{tree}', 'decision']]) {
      const s = setup(t, { data: { ...DATA, numbers: { ...DATA.numbers, nested: { ...DIR, dir: 'db/sub', print: '%04d' } } } });
      assert.equal(s.run(['session', 'start', 'a']).code, 0);
      s.git(['checkout', '-q', '-b', 'mate']);
      s.write('db/0002_mate.sql', 'mate');
      s.write('db/sub/0002_mate.sql', 'mate');
      s.write('DECISIONS.md', '### D-2 · mate\n');
      s.commit('mate');
      const oid = s.git(['rev-parse', name]);
      s.git(['checkout', '-q', 'main']);
      writeFileSync(join(s.dir, '.git', 'refs', 'heads', 'aaa'), `${'1'.repeat(40)}\n`); // left out, and hides no error after it
      damage(objectFile(s, oid));
      const r = s.run(['take', kind, '--session', 'a']);
      assert.equal(r.code, 1, `${name}: ${r.all}`);
      assert.match(r.err, /git cannot open .* on mate \(.*\), so the numbers in use are not known\. Run `git fetch --refetch origin`/);
    }
  }
});

test('a ref where the folder is a submodule has no numbers of this repo', (t) => {
  const s = setup(t, { init: false });
  const tree = spawnSync(REAL_GIT, ['mktree', '--missing'], { cwd: s.dir, env: s.env, input: `160000 commit ${'1'.repeat(40)}\tdb\n` }).stdout.toString().trim();
  s.git(['tag', 'sub', tree]);
  assert.deepEqual(highestOnAnyRef(s.dir, DIR), { n: 1, label: '0001_init.sql' });
});

test('a ref with both spellings of the folder counts the numbers in both', (t) => {
  const s = setup(t, { init: false });
  const readme = s.git(['rev-parse', 'main:README.md']);
  const raw = (args, input) => spawnSync(REAL_GIT, args, { cwd: s.dir, env: s.env, input }).stdout.toString().trim();
  const folder = (name) => raw(['mktree'], `100644 blob ${readme}\t${name}\n`);
  s.git(['tag', 'same', raw(['mktree', '-z'], `040000 tree ${folder('0004_a.sql')}\t${'é'.normalize('NFC')}\x00040000 tree ${folder('0004_b.sql')}\t${'é'.normalize('NFD')}\0`)]);
  const both = raw(['mktree', '-z'], `040000 tree ${folder('0004_a.sql')}\t${'é'.normalize('NFC')}\x00040000 tree ${folder('0003_b.sql')}\t${'é'.normalize('NFD')}\0`);
  s.git(['tag', 'both', both]);
  for (const form of ['NFC', 'NFD']) {
    const kind = { ...DIR, dir: 'é'.normalize(form) };
    assert.deepEqual(highestOnAnyRef(s.dir, kind), { n: 4, label: '0004_a.sql' });
    assert.deepEqual([...numbersAt(s.dir, 'both', kind).keys()].sort(), [3, 4]);
    assert.deepEqual(numbersAt(s.dir, 'same', kind).get(4).sort(), ['0004_a.sql', '0004_b.sql']);
  }
});

test('a folder with an entry cut short, or with no space after its mode, is an error', (t) => {
  const s = setup(t, { init: false });
  const raw = (args, input) => spawnSync(REAL_GIT, args, { cwd: s.dir, env: s.env, input }).stdout.toString().trim();
  const whole = Buffer.concat([Buffer.from('100644 0030_a.sql\0'), Buffer.alloc(20, 1)]);
  const noSpace = Buffer.concat([Buffer.from('1006440030_a.sql\0'), Buffer.alloc(20, 1)]);
  const [inName, inOid] = [whole.subarray(0, 12), whole.subarray(0, 24)];
  // Alone, and next to a whole entry.
  for (const parts of [[inName], [inOid], [whole, inName], [whole, inOid], [noSpace], [noSpace, whole]]) {
    const bad = raw(['hash-object', '-t', 'tree', '-w', '--literally', '--stdin'], Buffer.concat(parts));
    s.git(['tag', '-f', 'bad', raw(['mktree'], `040000 tree ${bad}\tdb\n`)]);
    assert.throws(() => highestOnAnyRef(s.dir, DIR), /git tree \w+ is damaged/);
  }
});

test('a warning from a git that works neither fails the read nor cuts it short', (t) => {
  const s = setup(t, { init: false });
  s.git(['checkout', '-q', '-b', 'big']);
  s.write('DECISIONS.md', `${'x'.repeat(65400)}\n### D-9 · last\n`); // git's output ends just past a 64 KiB pipe write
  s.commit('big');
  writeFileSync(join(s.dir, '.git', 'objects', 'info', 'alternates'), [0, 1, 2, 3].map((i) => `/gone${i}/objects\n`).join(''));
  for (let i = 0; i < 20; i++) assert.deepEqual(highestOnAnyRef(s.dir, FILE), { n: 9, label: '### D-9 · last' });
});
