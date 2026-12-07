// take, number import, number void.
import { one, run, tx } from './db.mjs';
import { highestOnAnyRef, branchTip, carries, numbersAt } from './git.mjs';
import { context, requireCaller, hubOnly, event, sessionByName, sessionById, branchFor, mayWork } from './context.mjs';
import { Exit, now, formatNumber, parseNumber } from './util.mjs';

function kindOf(ctx, kind) {
  const k = ctx.data.numbers[kind];
  if (!kind || !k) throw new Exit(1, `Unknown number kind ${kind || '(none)'}. Kinds in .sstack/shared.json: ${Object.keys(ctx.data.numbers).join(', ') || 'none'}.`);
  return k;
}

function targetSession(ctx, what) {
  const me = requireCaller(ctx, { role: true });
  if (!ctx.opts.for || ctx.opts.for === me.name) return me;
  const target = sessionByName(ctx, ctx.opts.for);
  if (!target) throw new Exit(1, `No session named ${ctx.opts.for}.`);
  hubOnly(ctx, what, target);
  return target;
}

// The floor git sets for a kind: the highest number on any ref. Read outside the transaction.
export const gitFloor = (ctx, k) => highestOnAnyRef(ctx.cwd, k)?.n ?? 0;

// The next number: one above the highest in the ledger or on any ref, whichever is higher.
// It never goes backwards, and the primary key (repo, kind, n) inside one BEGIN IMMEDIATE
// transaction means two callers get two numbers. The number belongs to the target's branch.
export function take(opts, [kind]) {
  const ctx = context(opts);
  const k = kindOf(ctx, kind);
  const target = targetSession(ctx, 'take --for');
  const branch = branchFor(ctx, target);
  const floor = gitFloor(ctx, k);
  const n = tx(ctx.db, () => {
    mayWork(ctx, target, branch);
    const max = one(ctx.db, 'SELECT MAX(n) AS m FROM numbers WHERE repo_id = ? AND kind = ?', ctx.repo.id, kind).m ?? 0;
    const next = Math.max(max, floor) + 1;
    run(ctx.db, "INSERT INTO numbers(repo_id, kind, n, session_id, branch, source, state, note, taken_at) VALUES (?, ?, ?, ?, ?, 'taken', 'held', ?, ?)",
      ctx.repo.id, kind, next, target.id, branch?.branch, opts.note, now());
    event(ctx, 'take', { kind, n: next, for: target.name, branch: branch?.branch ?? null });
    return next;
  }, 'take');
  return { text: formatNumber(k.print, n), data: { kind, n, printed: formatNumber(k.print, n), session: target.name, branch: branch?.branch ?? null } };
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
  const b = branchFor(ctx, target);
  const branch = b?.branch;
  const onDefault = numbersAt(ctx.cwd, ctx.defRef, k).has(n); // git, read outside the transaction
  tx(ctx.db, () => {
    mayWork(ctx, target, b);
    const row = one(ctx.db, 'SELECT * FROM numbers WHERE repo_id = ? AND kind = ? AND n = ?', ctx.repo.id, kind, n);
    if (row && row.state === 'void') throw new Exit(3, `${shown} is void. It is never given out again.`);
    if (landed(row, onDefault)) throw new Exit(3, `${landedText(ctx, shown, row)} Nothing was imported. Run \`sstack take ${kind} --for ${target.name}\` for a new one.`);
    if (row && row.source !== 'seen' && row.session_id !== target.id) {
      throw new Exit(3, `${shown} is held by ${sessionById(ctx, row.session_id)?.name || 'nobody'} (${row.source}, ${row.state}). Nothing was imported.`);
    }
    // A held number moves to another branch only when that branch is built on the commit that adds it.
    if (row && row.source !== 'seen' && row.branch && branch && row.branch !== branch
      && !carries(ctx.cwd, ctx.defRef, k, n, branchTip(ctx.cwd, branch), row.branch)) {
      throw new Exit(3, `${shown} is held on branch ${row.branch}. It moves to ${branch} only when ${branch} is built on the commit of ${row.branch} that adds it. Nothing was imported.`);
    }
    if (row) {
      run(ctx.db, "UPDATE numbers SET session_id = ?, branch = COALESCE(?, branch), source = 'imported', state = 'held', note = COALESCE(?, note) WHERE repo_id = ? AND kind = ? AND n = ?",
        target.id, branch, opts.note, ctx.repo.id, kind, n);
    } else {
      run(ctx.db, "INSERT INTO numbers(repo_id, kind, n, session_id, branch, source, state, note, taken_at) VALUES (?, ?, ?, ?, ?, 'imported', 'held', ?, ?)",
        ctx.repo.id, kind, n, target.id, branch, opts.note, now());
    }
    event(ctx, 'number import', { kind, n, for: target.name });
  }, 'number-import');
  return { text: `${shown} is now held by ${target.name}.`, data: { kind, n, session: target.name } };
}

// A number that landed never changes state or branch. It landed when the ledger says so, or when the
// default branch has it in git (a `seen` row init found there, or a merge the ledger missed). A `seen`
// number only on another branch is not landed, so import may claim it (cutover).
const landed = (row, onDefault) => onDefault || (row && row.source !== 'seen' && row.state === 'landed');
const landedText = (ctx, shown, row) => `${shown} landed on ${(row?.source !== 'seen' && row?.branch) || ctx.repo.default_branch}. A landed number never moves or changes.`;

// Owner or hub. The number is never given out again.
export function numberVoid(opts, [kind, text]) {
  const ctx = context(opts);
  const k = kindOf(ctx, kind);
  if (text === undefined) throw new Exit(1, 'Usage: sstack number void <kind> <n>');
  const me = requireCaller(ctx, { what: 'number void' });
  const n = parseNumber(text);
  const shown = formatNumber(k.print, n);
  const onDefault = numbersAt(ctx.cwd, ctx.defRef, k).has(n); // git, read outside the transaction
  tx(ctx.db, () => {
    const row = one(ctx.db, 'SELECT * FROM numbers WHERE repo_id = ? AND kind = ? AND n = ?', ctx.repo.id, kind, n);
    if (!row || row.session_id !== me.id) hubOnly(ctx, `Voiding ${shown}`, row ? sessionById(ctx, row.session_id) : null);
    if (landed(row, onDefault)) throw new Exit(3, `${landedText(ctx, shown, row)} Nothing was voided.`);
    if (row) run(ctx.db, "UPDATE numbers SET state = 'void' WHERE repo_id = ? AND kind = ? AND n = ?", ctx.repo.id, kind, n);
    else run(ctx.db, "INSERT INTO numbers(repo_id, kind, n, session_id, source, state, taken_at) VALUES (?, ?, ?, ?, 'imported', 'void', ?)", ctx.repo.id, kind, n, me.id, now());
    event(ctx, 'number void', { kind, n });
  }, 'number-void');
  return { text: `${shown} is void.`, data: { kind, n } };
}
