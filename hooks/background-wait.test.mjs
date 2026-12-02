import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unregistered, entrypoint } from './background-wait.mjs';

const line = (o) => JSON.stringify(o);
const started = (id) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] }, toolUseResult: { backgroundTaskId: id } });
const call = (name, input) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });
const queued = (id, status) => line({ type: 'queue-operation', operation: 'enqueue', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>` });
const delivered = (id) => line({ type: 'user', message: { role: 'user', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>` } });
const quoted = (text) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: text }] } });
const WAIT = 'mcp__t3-code__t3_background_wait';
const prompt = (text) => line({ type: 'user', message: { role: 'user', content: text } });

test('a background command still running and never registered is open', () => {
  assert.deepEqual(unregistered([started('b1')]), ['b1']);
});

test('a queued notification closes it', () => {
  assert.deepEqual(unregistered([started('b1'), queued('b1', 'completed')]), []);
});

test('a delivered notification closes it', () => {
  assert.deepEqual(unregistered([started('b1'), delivered('b1')]), []);
});

test('t3_background_wait closes it, and waiting=false opens it again', () => {
  assert.deepEqual(unregistered([started('b1'), call(WAIT, { taskIds: ['b1'] })]), []);
  assert.deepEqual(unregistered([started('b1'), call(WAIT, { taskIds: ['b1'] }), call(WAIT, { taskIds: ['b1'], waiting: false })]), ['b1']);
});

test('stopping the task closes it', () => {
  assert.deepEqual(unregistered([started('b1'), call('TaskStop', { task_id: 'b1' })]), []);
  assert.deepEqual(unregistered([started('b1'), call('KillShell', { shell_id: 'b1' })]), []);
});

test('text quoted in a tool result neither starts nor ends a task', () => {
  assert.deepEqual(unregistered([quoted('Command running in background with ID: q9')]), []);
  assert.deepEqual(unregistered([started('b1'), quoted('<task-notification><task-id>b1</task-id>')]), ['b1']);
});

test('all cases in one transcript', () => {
  const lines = [started('a'), started('b'), started('c'), started('d'), queued('a', 'killed'), call(WAIT, { taskIds: ['b'] }), call('TaskStop', { task_id: 'c' }), 'not json'];
  assert.deepEqual(unregistered(lines), ['d']);
});

test('a task that ended and was then unregistered stays ended', () => {
  assert.deepEqual(unregistered([started('b1'), call(WAIT, { taskIds: ['b1'] }), queued('b1', 'completed'), call(WAIT, { taskIds: ['b1'], waiting: false })]), []);
});

test('a mid-turn message does not end a task; the resume notice does', () => {
  assert.deepEqual(unregistered([prompt('go'), started('b2'), prompt('Pull request #1 was merged')]), ['b2']);
  assert.deepEqual(unregistered([prompt('go'), started('b2'), prompt('next'), queued('b2', 'stopped')]), []);
});

test('a task the hook already named, left running by a second stop, is not named again', () => {
  const named = line({ type: 'system', subtype: 'stop_hook_summary', hookErrors: ['Background task "b5", "b6" is still running. In T3, ...'] });
  assert.deepEqual(unregistered([started('b5'), started('b6'), started('b7'), named]), ['b7']);
});

test('another hook\'s error that starts the same way names nothing', () => {
  const other = line({ type: 'system', subtype: 'stop_hook_summary', hookErrors: ['Background task "b8" failed to start'] });
  assert.deepEqual(unregistered([started('b8'), other]), ['b8']);
});

test('ids with other characters still end and are named', () => {
  assert.deepEqual(unregistered([started('a.1'), queued('a.1', 'completed')]), []);
  const named = line({ type: 'system', subtype: 'stop_hook_summary', hookErrors: ['Background task "a.2" is still running.'] });
  assert.deepEqual(unregistered([started('a.2'), named]), []);
});

test('only a T3 session counts, by its latest entrypoint', () => {
  assert.equal(entrypoint([line({ entrypoint: 't3-code' }), line({ entrypoint: 'sdk-cli' })]), 'sdk-cli');
  assert.equal(entrypoint([line({ entrypoint: 't3-code' }), 'x']), 't3-code');
  assert.equal(entrypoint([]), undefined);
});
