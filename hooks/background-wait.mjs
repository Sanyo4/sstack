#!/usr/bin/env node
// Stop hook. In T3 Code, a background command does not outlive the turn:
// when the turn ends, T3 settles the thread and the command is killed, so it never
// wakes the session. Only a task passed to t3_background_wait keeps the thread working.
// This hook blocks the first stop while a task this session started is still running
// and was never passed to t3_background_wait, and names the call to make.
// Delete this hook once T3 keeps a thread working while a background task runs.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ENDED = /<task-id>([A-Za-z0-9_-]+)<\/task-id>/g;
const WAIT_TOOL = 'mcp__t3-code__t3_background_wait';
const LEAD = 'Background task ';
const QUOTED = /"([A-Za-z0-9_-]+)"/g;
const STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash']);

export function unregistered(lines) {
  const started = new Set();
  const ended = new Set();
  const waited = new Set();
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    // The harness's own task notification (queued, or delivered as a user turn) means the
    // task ended. A resumed session gets one for each task the last process left behind.
    // Text quoted inside a tool result does not count.
    const note = entry?.type === 'queue-operation' ? entry.content : typeof content === 'string' ? content : '';
    if (typeof note === 'string' && note.startsWith('<task-notification>')) {
      for (const m of note.matchAll(ENDED)) ended.add(m[1]);
    }
    // This hook named the task once already and the session stopped anyway: left running on purpose.
    if (entry?.type === 'system' && entry.subtype === 'stop_hook_summary') {
      for (const err of entry.hookErrors ?? []) {
        if (typeof err !== 'string' || !err.startsWith(LEAD)) continue;
        for (const m of err.slice(0, err.indexOf(' is still running')).matchAll(QUOTED)) waited.add(m[1]);
      }
    }
    // The harness records a backgrounded command's id on its own tool result.
    const bg = entry?.toolUseResult?.backgroundTaskId;
    if (bg) started.add(String(bg));
    const parts = Array.isArray(content) ? content : [];
    for (const part of parts) {
      if (part?.type === 'tool_use' && part.name === WAIT_TOOL) {
        for (const id of part.input?.taskIds ?? []) {
          if (part.input?.waiting === false) waited.delete(String(id));
          else waited.add(String(id));
        }
      }
      if (part?.type === 'tool_use' && STOP_TOOLS.has(part.name)) {
        const id = part.input?.task_id ?? part.input?.shell_id ?? part.input?.id;
        if (id) ended.add(String(id));
      }
    }
  }
  return [...started].filter((id) => !ended.has(id) && !waited.has(id));
}

function main() {
  if (!process.env.T3CODE_THREAD_ID) return;
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  if (!input || typeof input !== 'object' || input.stop_hook_active || !input.transcript_path) return;
  let lines;
  try {
    lines = readFileSync(input.transcript_path, 'utf8').split('\n');
  } catch {
    return;
  }
  // A claude process started inside a T3 thread inherits the env but has no T3 tools.
  if (!lines.some((l) => l.includes(WAIT_TOOL))) return;
  const open = unregistered(lines);
  if (open.length === 0) return;
  const ids = open.map((id) => `"${id}"`).join(', ');
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason:
        `${LEAD}${ids} is still running. In T3, ending the turn kills it and nothing wakes you. ` +
        `If you are waiting on it, call ${WAIT_TOOL} with taskIds [${ids}] now, then end your turn. ` +
        `If you meant to leave it running (a dev server, a watcher), end your turn again.`,
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
