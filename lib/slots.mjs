// The Check slots setting: `- Check slots: N.` in ~/.sstack/rules/AGENTS.md.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Exit } from './util.mjs';

export const rulesPath = () => process.env.SSTACK_RULES || join(homedir(), '.sstack', 'rules', 'AGENTS.md');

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
  let text;
  try { text = readFileSync(rulesPath(), 'utf8'); } catch { return 1; }
  const n = parseCheckSlots(text);
  if (n === null) throw new Exit(1, `${rulesPath()} has no line \`- Check slots: N.\`. Add it, or set SSTACK_CHECK_SLOTS.`);
  return n;
}
