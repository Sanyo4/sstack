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
const STOP_TOOLS = new Set(['TaskStop', 'KillShell', 'KillBash']);

export function unregistered(lines) {
  const started = new Set();
  const covered = new Set();
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    // The harness records a backgrounded command's id on its own tool result.
    const bg = entry?.toolUseResult?.backgroundTaskId;
    if (bg) started.add(String(bg));
    const content = entry?.message?.content;
    const parts = Array.isArray(content) ? content : [];
    for (const part of parts) {
      if (part?.type === 'tool_use' && part.name === WAIT_TOOL) {
        for (const id of part.input?.taskIds ?? []) {
          if (part.input?.waiting === false) covered.delete(String(id));
          else covered.add(String(id));
        }
      }
      if (part?.type === 'tool_use' && STOP_TOOLS.has(part.name)) {
        const id = part.input?.task_id ?? part.input?.shell_id ?? part.input?.id;
        if (id) covered.add(String(id));
      }
    }
    // The harness's own task notification (queued, or delivered as a user turn) means the
    // task ended. Text quoted inside a tool result does not count.
    const note = entry?.type === 'queue-operation' ? entry.content : typeof content === 'string' ? content : '';
    if (typeof note === 'string' && note.startsWith('<task-notification>')) {
      for (const m of note.matchAll(ENDED)) covered.add(m[1]);
    }
  }
  return [...started].filter((id) => !covered.has(id));
}

function main() {
  if (!process.env.T3CODE_THREAD_ID) return;
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  if (input.stop_hook_active || !input.transcript_path) return;
  let lines;
  try {
    lines = readFileSync(input.transcript_path, 'utf8').split('\n');
  } catch {
    return;
  }
  const open = unregistered(lines);
  if (open.length === 0) return;
  const ids = open.map((id) => `"${id}"`).join(', ');
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason:
        `Background task ${ids} is still running. In T3, ending the turn kills it and nothing wakes you. ` +
        `If you are waiting on it, call ${WAIT_TOOL} with taskIds [${ids}] now, then end your turn. ` +
        `If you meant to leave it running (a dev server, a watcher), end your turn again.`,
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
