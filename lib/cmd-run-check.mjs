// run-check: wait for a machine-wide check slot, run the full check in its own process group,
// record the result, free the slot. check-result: is a clean passing check recorded for a commit.
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { one, all, run, tx, stateDir } from './db.mjs';
import { git, revParse } from './git.mjs';
import { context, event, sessionById } from './context.mjs';
import { sameProcess, groupAlive, startTime } from './proc.mjs';
import { checkSlots, slotState } from './slots.mjs';
import { acquireLegacyLock, releaseLegacyLock } from './legacy-lock.mjs';
import { Exit, now, sleep, pollMs, shortTime } from './util.mjs';

const log = (line) => process.stderr.write(`sstack: ${line}\n`);

// How long a group gets between SIGTERM and SIGKILL.
const graceMs = () => Number(process.env.SSTACK_KILL_GRACE_MS) || 10000;
const signalGroup = (pgid, sig) => { try { process.kill(-pgid, sig); } catch { /* gone */ } };

// Stops a group this process started: SIGTERM, up to the grace, SIGKILL, then waits until it is empty.
// `hurry()` true skips what is left of the grace (a second signal to run-check).
async function stopGroup(pgid, hurry) {
  if (!groupAlive(pgid)) return;
  signalGroup(pgid, 'SIGTERM');
  const end = Date.now() + graceMs();
  while (groupAlive(pgid) && Date.now() < end && !hurry()) await sleep(50);
  if (!groupAlive(pgid)) return;
  log(`Process group ${pgid} still runs after SIGTERM. Sending SIGKILL.`);
  signalGroup(pgid, 'SIGKILL');
  while (groupAlive(pgid)) await sleep(50);
}

// The same, for the exit handler, where nothing async runs. Gives up 5 s after SIGKILL;
// then the slot row stays and the next waiter's pid and group test frees it.
function stopGroupSync(pgid) {
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  if (!groupAlive(pgid)) return true;
  signalGroup(pgid, 'SIGTERM');
  let end = Date.now() + graceMs();
  while (groupAlive(pgid) && Date.now() < end) pause(50);
  if (!groupAlive(pgid)) return true;
  signalGroup(pgid, 'SIGKILL');
  end = Date.now() + 5000;
  while (groupAlive(pgid) && Date.now() < end) pause(50);
  return !groupAlive(pgid);
}

// Inside a transaction. Drops dead waiters, frees stale slots, and gives a free slot to
// `waiterId` when it is the first live waiter. Returns the slot number, or null.
function trySlot(ctx, waiterId, n) {
  const { db } = ctx;
  for (const w of all(db, 'SELECT * FROM slot_waiters')) {
    if (w.id !== waiterId && !sameProcess(w.pid, w.pid_started)) run(db, 'DELETE FROM slot_waiters WHERE id = ?', w.id);
  }
  const freed = [];
  for (const s of all(db, 'SELECT * FROM slots')) {
    const state = slotState(s);
    if (state === 'live') continue;
    run(db, 'DELETE FROM slots WHERE slot = ?', s.slot);
    if (state === 'stale') {
      run(db, 'INSERT INTO events(at, repo_id, session_id, command, detail) VALUES (?, ?, ?, ?, ?)', now(), s.repo_id, s.session_id, 'slot stale',
        JSON.stringify({ slot: s.slot, pid: s.pid, pgid: s.pgid, why: 'run-check dead, group empty' }));
      freed.push(`Freed slot ${s.slot}: its run-check (pid ${s.pid}) is dead and its group is empty.`);
    } else {
      run(db, 'INSERT INTO events(at, repo_id, session_id, command, detail) VALUES (?, ?, ?, ?, ?)', now(), s.repo_id, s.session_id, 'slot deadline',
        JSON.stringify({ slot: s.slot, pid: s.pid, pgid: s.pgid, why: 'run-check dead, group still running past the deadline' }));
      freed.push(`Freed slot ${s.slot} after its deadline. Its run-check (pid ${s.pid}) died and process group ${s.pgid} still runs. Nobody kills it. Report this to your lead.`);
    }
  }
  const first = one(db, 'SELECT id FROM slot_waiters ORDER BY id LIMIT 1');
  if (first?.id !== waiterId) return { slot: null, freed };
  const used = new Set(all(db, 'SELECT slot FROM slots').map((r) => r.slot));
  if (used.size >= n) return { slot: null, freed };
  let slot = 1;
  while (used.has(slot)) slot++;
  return { slot, freed };
}

function holderLine(ctx) {
  const rows = all(ctx.db, 'SELECT * FROM slots ORDER BY slot');
  return rows.map((s) => `slot ${s.slot}: pid ${s.pid}, ${sessionById(ctx, s.session_id)?.name || 'no session'}, ${s.cwd}, since ${shortTime(s.started_at)}`).join('; ') || 'waiters ahead of you';
}

export async function runCheck(opts, rest) {
  const ctx = context(opts);
  const command = rest?.length ? rest.join(' ') : ctx.data.check?.command;
  if (!command) throw new Exit(1, 'No check command. Pass one after --, or set check.command in .sstack/shared.json.');
  if (process.env.SSTACK_SLOT === '1') {
    log('Already inside a check slot (SSTACK_SLOT=1); running the command without another slot.');
    return { code: await runPlain(command, ctx.cwd) };
  }
  const n = checkSlots();
  const me = { pid: process.pid, started: startTime(process.pid) };
  const headSha = revParse(ctx.cwd, 'HEAD');
  const dirty = (git(ctx.cwd, ['status', '--porcelain'], { allowFail: true }) || '').trim() ? 1 : 0;
  const timeoutMin = Number(ctx.data.check?.timeoutMinutes) || 45;
  const waiterId = tx(ctx.db, () => Number(run(ctx.db, 'INSERT INTO slot_waiters(pid, pid_started, repo_id, since) VALUES (?, ?, ?, ?)',
    me.pid, me.started, ctx.repo.id, now()).lastInsertRowid), 'slot-wait');

  let slot = null;
  let child = null;
  let legacyHeld = false;
  let finished = false;
  let signalled = 0;
  let hurry = false;
  let stopping = null;
  const startedAt = now();
  const legacyPath = ctx.data.check?.legacyLock || null;
  mkdirSync(join(stateDir(), 'logs'), { recursive: true });
  const logPath = join(stateDir(), 'logs', `${startedAt.replace(/[:.]/g, '-')}-${(headSha || 'nohead').slice(0, 10)}-${process.pid}.log`);

  // The one way out. It records the check, and frees the slot and the legacy lock only when
  // the check's group is empty. A group still running keeps the slot row for the pid and group test.
  const finish = (code) => {
    if (finished) return;
    finished = true;
    const empty = !child || !groupAlive(child.pid);
    try {
      tx(ctx.db, () => {
        run(ctx.db, 'DELETE FROM slot_waiters WHERE id = ?', waiterId);
        if (slot !== null) {
          if (child) run(ctx.db, 'INSERT INTO checks(repo_id, head_sha, dirty, command, exit_code, started_at, ended_at, session_id, log_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            ctx.repo.id, headSha, dirty, command, code, startedAt, now(), ctx.caller?.id, logPath);
          if (empty) run(ctx.db, 'DELETE FROM slots WHERE slot = ? AND pid = ?', slot, me.pid);
          event(ctx, 'run-check', { slot, exit: code, sha: headSha, dirty, freed: empty });
        }
      }, 'slot-free');
    } finally {
      if (legacyHeld && empty) releaseLegacyLock(legacyPath, me.pid);
    }
  };
  // Every stop of the check goes through here, once: a signal, the deadline, the end of the command.
  const stop = () => (stopping ||= stopGroup(child.pid, () => hurry));
  const onSignal = (num) => () => {
    if (signalled) { hurry = true; return; }
    signalled = num;
    if (child) { stop(); return; } // the main path below waits for the group, then finishes
    finish(128 + num);
    process.exit(128 + num);
  };
  const handlers = [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]].map(([sig, num]) => [sig, onSignal(num)]);
  for (const [sig, h] of handlers) process.on(sig, h);
  // An uncaught error or a stray process.exit: stop the group without the event loop, then finish.
  process.on('exit', () => {
    if (finished) return;
    if (child) stopGroupSync(child.pid);
    finish(1);
  });

  let told = false;
  for (;;) {
    const got = tx(ctx.db, () => {
      const r = trySlot(ctx, waiterId, n);
      if (r.slot !== null) {
        const t = new Date();
        run(ctx.db, 'INSERT INTO slots(slot, repo_id, session_id, cwd, head_sha, command, pid, pid_started, started_at, deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          r.slot, ctx.repo.id, ctx.caller?.id, ctx.cwd, headSha, command, me.pid, me.started, t.toISOString(), new Date(t.getTime() + timeoutMin * 60000).toISOString());
        run(ctx.db, 'DELETE FROM slot_waiters WHERE id = ?', waiterId);
      }
      return r;
    }, 'slot-take');
    for (const line of got.freed) log(line);
    if (got.slot !== null) { slot = got.slot; break; }
    if (!told) { log(`Waiting for a check slot (${n} on this machine). Held: ${holderLine(ctx)}.`); told = true; }
    await sleep(pollMs());
  }
  if (legacyPath) {
    await acquireLegacyLock(legacyPath, me.pid, { poll: pollMs(), log });
    legacyHeld = true;
  }
  log(`Took check slot ${slot}.`); // only now: the check runs next

  const out = createWriteStream(logPath);
  let code = 1;
  let deadline = null;
  let timedOut = false;
  let closed = Promise.resolve();
  try {
    child = spawn('/bin/sh', ['-c', command], { cwd: ctx.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SSTACK_SLOT: '1' } });
    const exited = new Promise((res) => child.on('exit', (c, sig) => res(c ?? 128 + (sig === 'SIGKILL' ? 9 : 15))));
    closed = new Promise((res) => child.on('close', res));
    tx(ctx.db, () => run(ctx.db, 'UPDATE slots SET pgid = ? WHERE slot = ? AND pid = ?', child.pid, slot, me.pid), 'slot-pgid');
    child.stdout.on('data', (d) => { process.stdout.write(d); out.write(d); });
    child.stderr.on('data', (d) => { process.stderr.write(d); out.write(d); });
    if (process.env.SSTACK_TEST_THROW === 'run-check') setTimeout(() => { throw new Error('test: an uncaught error in run-check'); }, 100);

    // Past the deadline this process stops its own group: SIGTERM, the grace, then SIGKILL.
    deadline = setTimeout(() => {
      timedOut = true;
      log(`The check passed its ${timeoutMin} min deadline. Stopping it.`);
      stop();
    }, timeoutMin * 60000);

    code = await exited;
  } finally {
    clearTimeout(deadline);
    // Whatever the command left in its group is stopped too, and the slot waits until the group is empty.
    if (child) await stop();
    await Promise.race([closed, sleep(2000)]); // a process that left the group may still hold the pipes
    await new Promise((res) => out.end(res));
    // A check stopped by a signal or the deadline failed, whatever its command returned when stopped.
    if (signalled) code = 128 + signalled;
    else if (timedOut) code = 124;
    finish(code);
    for (const [sig, h] of handlers) process.off(sig, h);
  }
  log(`Check exited ${code}. Log: ${logPath}`);
  return { code, data: { slot, exit: code, sha: headSha, dirty: !!dirty, log: logPath } };
}

function runPlain(command, cwd) {
  return new Promise((res) => {
    const c = spawn('/bin/sh', ['-c', command], { cwd, stdio: 'inherit' });
    c.on('close', (code) => res(code ?? 1));
  });
}

// Exits 0 when a clean, passing full check is recorded for that commit: a run of the repo's
// check.command (from .sstack/shared.json), not of another command given after --.
export function checkResult(opts) {
  const ctx = context(opts);
  const sha = revParse(ctx.cwd, opts.sha || 'HEAD');
  if (!sha) throw new Exit(1, `Unknown commit ${opts.sha}.`);
  const command = ctx.data.check?.command;
  if (!command) throw new Exit(4, 'No check.command in .sstack/shared.json, so no full check can be recorded. Add it.');
  const row = one(ctx.db, 'SELECT * FROM checks WHERE repo_id = ? AND head_sha = ? AND command = ? AND dirty = 0 AND exit_code = 0 ORDER BY id DESC LIMIT 1', ctx.repo.id, sha, command);
  if (!row) throw new Exit(4, `No clean, passing full check (${command}) is recorded for ${sha.slice(0, 12)}. Run \`sstack run-check\` with no command on a clean tree.`);
  return { text: `A clean full check passed for ${sha.slice(0, 12)} at ${shortTime(row.ended_at)}.`, data: { sha, check: row } };
}

