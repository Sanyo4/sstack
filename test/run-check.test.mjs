// The full-check slot (design section 6) and the old mkdir lock bridge (section 13).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, waitFor, DATA } from './helpers.mjs';

const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// Stops a process group our test started (through run-check), if it still runs.
const stopGroup = (pgid) => { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } };
const slotRow = (s) => s.sql('SELECT * FROM slots')[0];

async function startHolder(t, s, cmd = 'sleep 30') {
  const a = s.start(['run-check', '--', cmd]);
  assert.ok(await waitFor(() => slotRow(s)?.pgid), `run-check never took the slot: ${a.output()}`);
  const row = slotRow(s);
  t.after(() => stopGroup(row.pgid));
  return { a, row };
}

test('a clean passing run is recorded, and check-result finds it for that commit only', (t) => {
  const s = setup(t, { data: { ...DATA, check: { command: 'echo checked', timeoutMinutes: 45 } } });
  let r = s.run(['run-check']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /checked/);
  assert.equal(s.run(['check-result']).code, 0);
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM slots')[0].c, 0);
  r = s.run(['run-check', '--', 'exit 7']);
  assert.equal(r.code, 7);
  s.write('new.txt', 'x\n');
  s.commit('next');
  r = s.run(['check-result']);
  assert.equal(r.code, 4);
  assert.match(r.err, /No clean, passing full check/);
  s.write('dirty.txt', 'x\n');
  assert.equal(s.run(['run-check']).code, 0);
  assert.equal(s.run(['check-result']).code, 4, 'a dirty tree does not count');
});

test('with one slot, two run-checks never overlap and the second waits its turn', async (t) => {
  const s = setup(t);
  const log = join(s.base, 'order.log');
  const cmd = (name) => `echo start-${name} >> ${log}; sleep 1; echo end-${name} >> ${log}`;
  const a = s.start(['run-check', '--', cmd('a')]);
  assert.ok(await waitFor(() => slotRow(s)));
  const b = s.start(['run-check', '--', cmd('b')]);
  const [ra, rb] = await Promise.all([a.done, b.done]);
  assert.equal(ra.code, 0, ra.all);
  assert.equal(rb.code, 0, rb.all);
  assert.match(rb.err, /Waiting for a check slot \(1 on this machine\)\. Held: slot 1: pid \d+/);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['start-a', 'end-a', 'start-b', 'end-b']);
});

test('died holding the check slot: run-check pid dead and group empty, the next waiter takes it', async (t) => {
  const s = setup(t);
  const { a, row } = await startHolder(t, s);
  process.kill(a.pid, 'SIGKILL');
  await a.done;
  stopGroup(row.pgid);
  assert.ok(await waitFor(() => !groupAlive(row.pgid)));
  const r = s.run(['run-check', '--', 'echo second']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.err, /Freed slot 1: its run-check \(pid \d+\) is dead and its group is empty/);
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM events WHERE command = 'slot stale'")[0].c, 1);
});

test('died holding the check slot while its group still runs: not taken until the deadline', async (t) => {
  const s = setup(t, { data: { ...DATA, check: { command: 'true', timeoutMinutes: 0.05 } } }); // 3 s deadline
  const { a, row } = await startHolder(t, s);
  process.kill(a.pid, 'SIGKILL');
  await a.done;
  assert.ok(groupAlive(row.pgid), 'the orphaned check should still run');
  const b = s.start(['run-check', '--', 'echo second']);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(b.exitCode, null, `the waiter took a slot whose group still runs: ${b.output()}`);
  assert.equal(slotRow(s).pid, row.pid);
  const rb = await b.done;
  assert.equal(rb.code, 0, rb.all);
  assert.match(rb.err, /Freed slot 1 after its deadline\. .*process group \d+ still runs\. Nobody kills it\. Report this to your lead\./);
  assert.ok(groupAlive(row.pgid), 'nobody kills a group they did not start');
  assert.equal(s.sql("SELECT COUNT(*) AS c FROM events WHERE command = 'slot deadline'")[0].c, 1);
});

test('SIGTERM to run-check stops its own group, records the result and frees the slot', async (t) => {
  const s = setup(t);
  const { a, row } = await startHolder(t, s);
  process.kill(a.pid, 'SIGTERM');
  const r = await a.done;
  assert.equal(r.code, 143);
  assert.ok(await waitFor(() => !groupAlive(row.pgid)), 'its group was not stopped');
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM slots')[0].c, 0);
  assert.equal(s.sql('SELECT exit_code FROM checks')[0].exit_code, 143);
});

test('a dead waiter is dropped and does not hold up the queue', async (t) => {
  const s = setup(t);
  const { a, row } = await startHolder(t, s, 'sleep 2');
  const w = s.start(['run-check', '--', 'true']);
  assert.ok(await waitFor(() => s.sql('SELECT COUNT(*) AS c FROM slot_waiters')[0].c === 1));
  process.kill(w.pid, 'SIGKILL');
  await w.done;
  const r = s.run(['run-check', '--', 'echo third']);
  assert.equal(r.code, 0, r.all);
  assert.equal((await a.done).code, 0);
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM slot_waiters')[0].c, 0);
  stopGroup(row.pgid);
});

// The legacy mkdir lock. The path comes from check.legacyLock; tests use a temp folder.
function legacySetup(t) {
  const s0 = setup(t, { init: false });
  const lock = join(s0.base, 'legacy-check.lock');
  const data = { ...DATA, check: { command: 'true', timeoutMinutes: 45, legacyLock: lock } };
  s0.write('.sstack/shared.json', JSON.stringify(data, null, 2));
  s0.commit('legacy lock');
  assert.equal(s0.run(['init']).code, 0);
  return { s: s0, lock };
}

const deadPid = async () => {
  const c = spawn('true');
  await new Promise((r) => c.on('close', r));
  return c.pid;
};

test('legacy lock: run-check creates it with its own pid and removes it at exit', (t) => {
  const { s, lock } = legacySetup(t);
  const seen = join(s.base, 'seen');
  const r = s.run(['run-check', '--', `cat ${lock}/pid > ${seen}; echo $PPID >> ${seen}`]);
  assert.equal(r.code, 0, r.all);
  const [held, runCheckPid] = readFileSync(seen, 'utf8').trim().split('\n');
  assert.ok(Number(held) > 0);
  assert.equal(held, runCheckPid, 'the lock holds the pid of run-check, the parent of the check command');
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM events WHERE command = ?', 'run-check')[0].c, 1);
  assert.ok(!existsSync(lock), 'the lock was left behind');
});

test('legacy lock: waits while a live pid holds it, keeping the slot', async (t) => {
  const { s, lock } = legacySetup(t);
  const holder = spawn('sleep', ['30']);
  t.after(() => holder.kill('SIGKILL'));
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), `${holder.pid}\n`);
  const a = s.start(['run-check', '--', 'echo ran']);
  assert.ok(await waitFor(() => /Waiting for a check slot: the legacy lock .* held by pid \d+/.test(a.output())), a.output());
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(a.exitCode, null, 'run-check ran while a live pid held the legacy lock');
  assert.equal(s.sql('SELECT COUNT(*) AS c FROM slots')[0].c, 1, 'the slot is kept while waiting');
  assert.equal(readFileSync(join(lock, 'pid'), 'utf8').trim(), String(holder.pid));
  holder.kill('SIGKILL');
  const r = await a.done;
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /ran/);
  assert.ok(!existsSync(lock));
});

test('legacy lock: clears it when its pid is dead', async (t) => {
  const { s, lock } = legacySetup(t);
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), `${await deadPid()}\n`);
  const r = s.run(['run-check', '--', 'echo ran']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.err, /Cleared a stale legacy lock/);
  assert.ok(!existsSync(lock));
});

test('legacy lock: at exit removes only its own lock', async (t) => {
  const { s, lock } = legacySetup(t);
  const other = spawn('sleep', ['30']);
  t.after(() => other.kill('SIGKILL'));
  // While run-check holds it, someone replaces the lock with their own (the old cleaner raced it).
  const r = s.run(['run-check', '--', `echo ${other.pid} > ${lock}/pid`]);
  assert.equal(r.code, 0, r.all);
  assert.ok(existsSync(lock), 'run-check removed a lock that was not its own');
  assert.equal(readFileSync(join(lock, 'pid'), 'utf8').trim(), String(other.pid));
});

test('legacy lock: a signal and a failed command both release it', async (t) => {
  const { s, lock } = legacySetup(t);
  assert.equal(s.run(['run-check', '--', 'exit 3']).code, 3);
  assert.ok(!existsSync(lock), 'a failed command left the lock');
  const a = s.start(['run-check', '--', 'sleep 30']);
  assert.ok(await waitFor(() => existsSync(join(lock, 'pid')) && slotRow(s)?.pgid));
  const pgid = slotRow(s).pgid;
  t.after(() => stopGroup(pgid));
  for (const sig of ['SIGHUP']) process.kill(a.pid, sig);
  const r = await a.done;
  assert.equal(r.code, 129);
  assert.ok(!existsSync(lock), 'SIGHUP left the lock');
});
