// take, number import, number void.
import { one, run, tx } from './db.mjs';
import { highestOnAnyRef } from './git.mjs';
import { context, requireCaller, hubOnly, event, sessionByName, sessionById } from './context.mjs';
import { Exit, now, formatNumber, parseNumber } from './util.mjs';

function kindOf(ctx, kind) {
  const k = ctx.data.numbers[kind];
  if (!kind || !k) throw new Exit(1, `Unknown number kind ${kind || '(none)'}. Kinds in .sstack/shared.json: ${Object.keys(ctx.data.numbers).join(', ') || 'none'}.`);
  return k;
}

function targetSession(ctx, what) {
  const me = requireCaller(ctx);
  if (!ctx.opts.for || ctx.opts.for === me.name) return me;
  const target = sessionByName(ctx, ctx.opts.for);
  if (!target) throw new Exit(1, `No session named ${ctx.opts.for}.`);
  hubOnly(ctx, what, target);
  return target;
}

// The next number: one above the highest ever recorded. It never goes backwards, and the
// primary key (repo, kind, n) inside one BEGIN IMMEDIATE transaction means two callers get two numbers.
export function take(opts, [kind]) {
  const ctx = context(opts);
  const k = kindOf(ctx, kind);
  const target = targetSession(ctx, 'take --for');
  const known = one(ctx.db, 'SELECT COUNT(*) AS c FROM numbers WHERE repo_id = ? AND kind = ?', ctx.repo.id, kind).c;
  const floor = known ? null : highestOnAnyRef(ctx.cwd, k); // a kind added after init: read its floor from git once
  const n = tx(ctx.db, () => {
    const max = one(ctx.db, 'SELECT MAX(n) AS m FROM numbers WHERE repo_id = ? AND kind = ?', ctx.repo.id, kind).m ?? 0;
    const next = Math.max(max, floor?.n ?? 0) + 1;
    run(ctx.db, "INSERT INTO numbers(repo_id, kind, n, session_id, branch, source, state, note, taken_at) VALUES (?, ?, ?, ?, ?, 'taken', 'held', ?, ?)",
      ctx.repo.id, kind, next, target.id, ctx.info.branch, opts.note, now());
    event(ctx, 'take', { kind, n: next, for: target.name });
    return next;
  }, 'take');
  return { text: formatNumber(k.print, n), data: { kind, n, printed: formatNumber(k.print, n), session: target.name } };
}

// Hub only. Records a number given out by hand (cutover).
export function numberImport(opts, [kind, text]) {
  const ctx = context(opts);
  const k = kindOf(ctx, kind);
  if (text === undefined || !opts.for) throw new Exit(1, 'Usage: sstack number import <kind> <n> --for <session>');
  const target = sessionByName(ctx, opts.for);
  if (!target) throw new Exit(1, `No session named ${opts.for}.`);
  hubOnly(ctx, 'number import', target);
  const n = parseNumber(text);
  const shown = formatNumber(k.print, n);
  tx(ctx.db, () => {
    const row = one(ctx.db, 'SELECT * FROM numbers WHERE repo_id = ? AND kind = ? AND n = ?', ctx.repo.id, kind, n);
    if (row && row.state === 'void') throw new Exit(3, `${shown} is void. It is never given out again.`);
    if (row && row.source !== 'seen' && row.session_id !== target.id) {
      throw new Exit(3, `${shown} is held by ${sessionById(ctx, row.session_id)?.name || 'nobody'} (${row.source}, ${row.state}). Nothing was imported.`);
    }
    if (row) {
      run(ctx.db, "UPDATE numbers SET session_id = ?, source = 'imported', state = 'held', note = COALESCE(?, note) WHERE repo_id = ? AND kind = ? AND n = ?",
        target.id, opts.note, ctx.repo.id, kind, n);
    } else {
      run(ctx.db, "INSERT INTO numbers(repo_id, kind, n, session_id, source, state, note, taken_at) VALUES (?, ?, ?, ?, 'imported', 'held', ?, ?)",
        ctx.repo.id, kind, n, target.id, opts.note, now());
    }
    event(ctx, 'number import', { kind, n, for: target.name });
  }, 'number-import');
  return { text: `${shown} is now held by ${target.name}.`, data: { kind, n, session: target.name } };
}

// Owner or hub. The number is never given out again.
export function numberVoid(opts, [kind, text]) {
  const ctx = context(opts);
  const k = kindOf(ctx, kind);
  if (text === undefined) throw new Exit(1, 'Usage: sstack number void <kind> <n>');
  const me = requireCaller(ctx);
  const n = parseNumber(text);
  const shown = formatNumber(k.print, n);
  tx(ctx.db, () => {
    const row = one(ctx.db, 'SELECT * FROM numbers WHERE repo_id = ? AND kind = ? AND n = ?', ctx.repo.id, kind, n);
    if (!row || row.session_id !== me.id) hubOnly(ctx, `Voiding ${shown}`, row ? sessionById(ctx, row.session_id) : null);
    if (row) run(ctx.db, "UPDATE numbers SET state = 'void' WHERE repo_id = ? AND kind = ? AND n = ?", ctx.repo.id, kind, n);
    else run(ctx.db, "INSERT INTO numbers(repo_id, kind, n, session_id, source, state, taken_at) VALUES (?, ?, ?, ?, 'imported', 'void', ?)", ctx.repo.id, kind, n, me.id, now());
    event(ctx, 'number void', { kind, n });
  }, 'number-void');
  return { text: `${shown} is void.`, data: { kind, n } };
}
