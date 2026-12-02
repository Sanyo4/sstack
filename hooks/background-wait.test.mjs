import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unregistered } from './background-wait.mjs';

const line = (o) => JSON.stringify(o);
const started = (id) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] }, toolUseResult: { backgroundTaskId: id } });
const call = (name, input) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });
const queued = (id, status) => line({ type: 'queue-operation', operation: 'enqueue', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>` });
const delivered = (id) => line({ type: 'user', message: { role: 'user', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>` } });
const quoted = (text) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: text }] } });
const WAIT = 'mcp__t3-code__t3_background_wait';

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
