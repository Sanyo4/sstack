// `status` asks gh which repo it uses, then GitHub about every open branch in one request, and reads the
// answers as `gh pr list` would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
const batches = (s) => s.ghCalls().filter((c) => c.startsWith('api graphql'));
const lists = (s) => s.ghCalls().filter((c) => c.startsWith('pr list'));

// One session per branch.
function sessions(t, branches) {
  const s = setup(t);
  branches.forEach((b, i) => {
    s.git(['checkout', '-q', '-b', b, 'main']);
    const r = s.run(['session', 'start', `s${i}`]);
    assert.equal(r.code, 0, r.all);
  });
  s.git(['checkout', '-q', 'main']);
  return s;
}
const status = (s) => { const r = s.run(['status']); assert.equal(r.code, 0, r.all); return r.out; };
const states = (s) => Object.fromEntries(s.sql('SELECT branch, state, pr FROM branches').map((b) => [b.branch, `${b.state} ${b.pr}`]));

test('status asks about every branch in one request, whatever characters the names hold', (t) => {
  const names = ['feat/open', 'it\'s-"quoted"', 'naïve/☃', '{owner}', 'a=b', '$b0', '123'];
  const s = sessions(t, names);
  s.gh(Object.fromEntries(names.map((n, i) => [`list ${n}`, i ? [{ number: i, state: 'MERGED' }] : [{ number: 90, state: 'OPEN' }]])));
  const out = status(s);
  assert.equal(s.ghCalls().length, 2, s.ghCalls().join('\n')); // the repo's name, then the branches
  const query = batches(s)[0].split(' query=')[1];
  for (const n of names.filter((x) => x !== '$b0')) assert.ok(!query.includes(n), `${n} was written into the query`);
  names.slice(1).forEach((n, i) => assert.ok(out.includes(`${n}: PR #${i + 1} merged`), out));
  assert.deepEqual(states(s), Object.fromEntries(names.map((n, i) => [n, i ? `merged ${i}` : 'open 90'])));
});

test('more than 50 branches still all get their answer', (t) => {
  const s = sessions(t, ['feat-0']);
  const id = s.sql('SELECT id, repo_id, session_id FROM branches')[0];
  for (let i = 1; i < 60; i++) {
    s.git(['branch', `feat-${i}`]);
    s.sql("INSERT INTO branches(repo_id, session_id, branch, state) VALUES (?, ?, ?, 'open')", id.repo_id, id.session_id, `feat-${i}`);
  }
  s.gh(Object.fromEntries([...Array(60).keys()].map((i) => [`list feat-${i}`, [{ number: 100 + i, state: i === 59 ? 'MERGED' : 'OPEN' }]])));
  status(s);
  assert.equal(batches(s).length, 2);
  for (let i = 0; i < 60; i++) assert.equal(states(s)[`feat-${i}`], `${i === 59 ? 'merged' : 'open'} ${100 + i}`);
});

test('a branch name with several PRs: open beats merged beats closed, and no PR leaves the branch open', (t) => {
  const s = sessions(t, ['feat-a', 'feat-b', 'feat-c', 'feat-d']);
  s.gh({
    'list feat-a': [{ number: 9, state: 'CLOSED' }, { number: 8, state: 'MERGED' }, { number: 7, state: 'OPEN' }],
    'list feat-b': [{ number: 6, state: 'CLOSED' }, { number: 5, state: 'MERGED' }],
    'list feat-c': [{ number: 4, state: 'CLOSED' }],
    'list feat-d': [],
  });
  status(s);
  assert.deepEqual([batches(s).length, lists(s).length], [1, 0]);
  assert.deepEqual(states(s), { 'feat-a': 'open 7', 'feat-b': 'merged 5', 'feat-c': 'closed 4', 'feat-d': 'open null' });
});

test('status asks only about branches last checked 60 s ago or more, and never about a done session\'s', (t) => {
  const s = sessions(t, ['feat-a', 'feat-b', 'feat-c']);
  s.gh(Object.fromEntries(['a', 'b', 'c'].map((x, i) => [`list feat-${x}`, [{ number: i + 1, state: 'OPEN' }]])));
  status(s);
  status(s);
  assert.equal(s.ghCalls().length, 2, 'a second status within 60 s asked again');
  s.sql("UPDATE branches SET checked_at = ? WHERE branch != 'feat-c'", minutesAgo(1.02));
  s.sql("UPDATE sessions SET state = 'done' WHERE name = 's1'");
  assert.match(status(s), /feat-b: session s1 is done/);
  assert.equal(s.ghCalls().length, 4);
  const asked = batches(s)[1];
  assert.ok(asked.includes('=feat-a') && !asked.includes('=feat-b') && !asked.includes('=feat-c'), asked);
});

test('a partial answer releases only what it answers; the rest is unknown and stands', (t) => {
  const s = sessions(t, ['feat-a', 'feat-b', 'feat-c']);
  // feat-b gets no answer. feat-c gets a list with a hole in it, so its open PR may be the missing one.
  s.gh({ 'list feat-a': [{ number: 1, state: 'MERGED' }], 'list feat-c': [null, { number: 3, state: 'CLOSED' }] });
  status(s);
  assert.deepEqual([batches(s).length, lists(s).length], [1, 0]);
  assert.deepEqual(states(s), { 'feat-a': 'merged 1', 'feat-b': 'open null', 'feat-c': 'open null' });
});

test('a failed or rate-limited answer is unknown for every branch and releases nothing', (t) => {
  const s = sessions(t, ['feat-a', 'feat-b']);
  s.gh({ 'list feat-a': [{ number: 1, state: 'MERGED' }], 'list feat-b': [{ number: 2, state: 'MERGED' }] });
  const bad = [
    { body: '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}', exit: 1 },
    { body: '{"data":null,"errors":[{"message":"timeout"}]}', exit: 1 },
    { body: '{"data":{"b0":{"pullRequests":{"nodes":[{"number":1,"sta', exit: 0 },
    { body: '', exit: 1 },
  ];
  for (const graphql of bad) {
    s.sql('UPDATE branches SET checked_at = NULL');
    s.gh({ graphql });
    status(s);
    assert.deepEqual(states(s), { 'feat-a': 'open null', 'feat-b': 'open null' }, graphql.body);
  }
  assert.equal(batches(s).length, bad.length);
  assert.equal(lists(s).length, 0, 'an unknown answer was asked for again, one branch at a time');
});

test('the request goes to the repo gh names, on any host; when gh names none, each branch is asked through gh pr list', (t) => {
  const s = sessions(t, ['feat-a', 'feat-b']);
  const answers = { 'list feat-a': [{ number: 1, state: 'OPEN' }], 'list feat-b': [{ number: 2, state: 'OPEN' }] };
  s.gh({ ...answers, browse: 'https://git.example.com/org/a.repo' });
  status(s);
  assert.match(batches(s)[0], /^api graphql --hostname git\.example\.com -f owner=org -f repo=a\.repo /);
  for (const browse of [null, 'no such thing', 'https://git.example.com/org', 'https://git.example.com:8443/o/r']) {
    s.sql('UPDATE branches SET checked_at = NULL, pr = NULL');
    const before = lists(s).length;
    s.gh({ ...answers, browse });
    status(s);
    assert.deepEqual([batches(s).length, lists(s).length - before], [1, 2]);
    assert.deepEqual(states(s), { 'feat-a': 'open 1', 'feat-b': 'open 2' });
  }
});
