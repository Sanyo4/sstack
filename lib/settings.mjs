// Settings lines (`- Name: value.`) in the user's global file (~/.claude/CLAUDE.md), else in
// ~/.sstack/rules/AGENTS.md. The first file with the line wins, as the core rules say.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Exit } from './util.mjs';

export const rulesPath = () => process.env.SSTACK_RULES || join(homedir(), '.sstack', 'rules', 'AGENTS.md');
export const globalPath = () => join(homedir(), '.claude', 'CLAUDE.md');
export const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

export const MERGE_QUEUE = ['batch', 'serial'];

// `- Merge queue: batch.` -> 'batch'. Null when the text has no such line or an unknown value.
export function parseMergeQueue(text) {
  const m = (text || '').match(/^\s*-\s*Merge queue:\s*`?([a-z]+)`?/m);
  return m && MERGE_QUEUE.includes(m[1]) ? m[1] : null;
}

// The Merge queue setting: SSTACK_MERGE_QUEUE, else the global file, else the S Stack rules, else batch.
// `repoText` is the repo's own instruction files on its default branch. They may only narrow the
// setting (batch to serial), never widen it. Returns { mode, from }.
export function mergeQueueMode(repoText) {
  const env = process.env.SSTACK_MERGE_QUEUE;
  let found = null;
  if (env) {
    if (!MERGE_QUEUE.includes(env)) throw new Exit(1, `SSTACK_MERGE_QUEUE must be ${MERGE_QUEUE.join(' or ')}, not ${env}.`);
    found = { mode: env, from: 'SSTACK_MERGE_QUEUE' };
  }
  for (const path of [globalPath(), rulesPath()]) {
    if (found) break;
    const mode = parseMergeQueue(readText(path));
    if (mode) found = { mode, from: path };
  }
  found ||= { mode: 'batch', from: 'default' };
  if (found.mode === 'batch' && parseMergeQueue(repoText) === 'serial') found = { mode: 'serial', from: "the repo's instruction file" };
  return found;
}
