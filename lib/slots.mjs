// The Check slots setting: `- Check slots: N.` in the user's global file (~/.claude/CLAUDE.md),
// else in ~/.sstack/rules/AGENTS.md. The first file with the line wins; SSTACK_CHECK_SLOTS beats both.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Exit } from './util.mjs';
import { sameProcess, groupAlive } from './proc.mjs';

export const rulesPath = () => process.env.SSTACK_RULES || join(homedir(), '.sstack', 'rules', 'AGENTS.md');
export const globalPath = () => join(homedir(), '.claude', 'CLAUDE.md');

export function parseCheckSlots(text) {
  const m = text.match(/^\s*-\s*Check slots:\s*(\d+)\b/m);
  return m && Number(m[1]) >= 1 ? Number(m[1]) : null;
}

export function checkSlots() {
  const env = process.env.SSTACK_CHECK_SLOTS;
  if (env) {
    if (!/^\d+$/.test(env) || Number(env) < 1) throw new Exit(1, `SSTACK_CHECK_SLOTS must be a whole number of 1 or more, not ${env}.`);
    return Number(env);
  }
  const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
  const mine = parseCheckSlots(read(globalPath()) || '');
  if (mine !== null) return mine;
  const text = read(rulesPath());
  if (text === null) return 1;
  const n = parseCheckSlots(text);
  if (n === null) throw new Exit(1, `${rulesPath()} has no line \`- Check slots: N.\`. Add it, or set SSTACK_CHECK_SLOTS.`);
  return n;
}

// Is a held slot live? The one rule, used by run-check's waiters and the merge-turn stall.
// 'live': its run-check is alive (it frees the slot itself), or its run-check died and its
// group still runs before the deadline. 'stale': run-check dead and the group empty.
// 'deadline': run-check dead and the group still runs past the deadline.
export function slotState(s) {
  if (sameProcess(s.pid, s.pid_started)) return 'live';
  if (!groupAlive(s.pgid)) return 'stale';
  if (s.deadline_at && Date.now() > Date.parse(s.deadline_at)) return 'deadline';
  return 'live';
}
