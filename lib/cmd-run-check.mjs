// run-check: wait for a machine-wide check slot, run the full check in its own process group,
// record the result, free the slot. check-result: is a clean passing check recorded for a commit.
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { one, all, run, tx, stateDir } from './db.mjs';
import { git, revParse } from './git.mjs';
import { context, event, sessionById } from './context.mjs';
import { sameProcess, groupAlive, startTime } from './proc.mjs';
import { checkSlots } from './slots.mjs';
import { acquireLegacyLock, releaseLegacyLock } from './legacy-lock.mjs';
import { Exit, now, sleep, pollMs, shortTime } from './util.mjs';

const log = (line) => process.stderr.write(`sstack: ${line}\n`);

// Inside a transaction. Drops dead waiters, frees stale slots, and gives a free slot to
// `waiterId` when it is the first live waiter. Returns the slot number, or null.
function trySlot(ctx, waiterId, n) {
  const { db } = ctx;
  for (const w of all(db, 'SELECT * FROM slot_waiters')) {
    if (w.id !== waiterId && !sameProcess(w.pid, w.pid_started)) run(db, 'DELETE FROM slot_waiters WHERE id = ?', w.id);
  }
  const freed = [];
  for (const s of all(db, 'SELECT * FROM slots')) {
    if (sameProcess(s.pid, s.pid_started)) continue; // its run-check is alive: it frees the slot itself
    if (!groupAlive(s.pgid)) {
      run(db, 'DELETE FROM slots WHERE slot = ?', s.slot);
      run(db, 'INSERT INTO events(at, repo_id, session_id, command, detail) VALUES (?, ?, ?, ?, ?)', now(), s.repo_id, s.session_id, 'slot stale',
        JSON.stringify({ slot: s.slot, pid: s.pid, pgid: s.pgid, why: 'run-check dead, group empty' }));
      freed.push(`Freed slot ${s.slot}: its run-check (pid ${s.pid}) is dead and its group is empty.`);
    } else if (s.deadline_at && Date.now() > Date.parse(s.deadline_at)) {
      run(db, 'DELETE FROM slots WHERE slot = ?', s.slot);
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
  const startedAt = now();
  const legacyPath = ctx.data.check?.legacyLock || null;
  mkdirSync(join(stateDir(), 'logs'), { recursive: true });
  const logPath = join(stateDir(), 'logs', `${startedAt.replace(/[:.]/g, '-')}-${(headSha || 'nohead').slice(0, 10)}-${process.pid}.log`);

  // Every exit path frees what this process holds: the waiter row, the slot, the legacy lock.
  const finish = (code) => {
    if (finished) return;
    finished = true;
    if (child && child.exitCode === null && child.signalCode === null && groupAlive(child.pid)) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
    }
    try {
      tx(ctx.db, () => {
        run(ctx.db, 'DELETE FROM slot_waiters WHERE id = ?', waiterId);
        if (slot !== null) {
          run(ctx.db, 'INSERT INTO checks(repo_id, head_sha, dirty, command, exit_code, started_at, ended_at, session_id, log_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            ctx.repo.id, headSha, dirty, command, code, startedAt, now(), ctx.caller?.id, logPath);
          run(ctx.db, 'DELETE FROM slots WHERE slot = ? AND pid = ?', slot, me.pid);
          event(ctx, 'run-check', { slot, exit: code, sha: headSha, dirty });
        }
      }, 'slot-free');
    } finally {
      if (legacyHeld) releaseLegacyLock(legacyPath, me.pid);
    }
  };
  const onSignal = (sig, num) => () => { finish(128 + num); process.exit(128 + num); };
  const handlers = [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]].map(([sig, num]) => [sig, onSignal(sig, num)]);
  for (const [sig, h] of handlers) process.on(sig, h);
  process.on('exit', () => finish(1));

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
  log(`Took check slot ${slot}.`);

  if (legacyPath) {
    await acquireLegacyLock(legacyPath, me.pid, { poll: pollMs(), log });
    legacyHeld = true;
  }

  const out = createWriteStream(logPath);
  child = spawn('/bin/sh', ['-c', command], { cwd: ctx.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SSTACK_SLOT: '1' } });
  tx(ctx.db, () => run(ctx.db, 'UPDATE slots SET pgid = ? WHERE slot = ? AND pid = ?', child.pid, slot, me.pid), 'slot-pgid');
  child.stdout.on('data', (d) => { process.stdout.write(d); out.write(d); });
  child.stderr.on('data', (d) => { process.stderr.write(d); out.write(d); });

  // Past the deadline this process stops its own group.
  const deadline = setTimeout(() => {
    log(`The check passed its ${timeoutMin} min deadline. Stopping it.`);
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
  }, timeoutMin * 60000);

  const code = await new Promise((res) => child.on('close', (c, sig) => res(c ?? 128 + (sig === 'SIGKILL' ? 9 : 15))));
  clearTimeout(deadline);
  await new Promise((res) => out.end(res));
  finish(code);
  for (const [sig, h] of handlers) process.off(sig, h);
  log(`Check exited ${code}. Log: ${logPath}`);
  return { code, data: { slot, exit: code, sha: headSha, dirty: !!dirty, log: logPath } };
}

function runPlain(command, cwd) {
  return new Promise((res) => {
    const c = spawn('/bin/sh', ['-c', command], { cwd, stdio: 'inherit' });
    c.on('close', (code) => res(code ?? 1));
  });
}

// Exits 0 when a clean, passing full check is recorded for that commit.
export function checkResult(opts) {
  const ctx = context(opts);
  const sha = revParse(ctx.cwd, opts.sha || 'HEAD');
  if (!sha) throw new Exit(1, `Unknown commit ${opts.sha}.`);
  const row = one(ctx.db, 'SELECT * FROM checks WHERE repo_id = ? AND head_sha = ? AND dirty = 0 AND exit_code = 0 ORDER BY id DESC LIMIT 1', ctx.repo.id, sha);
  if (!row) throw new Exit(4, `No clean, passing full check is recorded for ${sha.slice(0, 12)}. Run \`sstack run-check\` on a clean tree.`);
  return { text: `A clean full check passed for ${sha.slice(0, 12)} at ${shortTime(row.ended_at)}.`, data: { sha, check: row } };
}

