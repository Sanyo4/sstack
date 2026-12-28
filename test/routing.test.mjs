// Read the tables a lead uses. Behavioural scenarios live in test/workflows.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMergeQueue } from '../lib/settings.mjs';
import { parseCheckSlots } from '../lib/slots.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const routing = read('skills/routing/SKILL.md');
const roles = read('skills/routing/roles.md');
const rules = read('rules/AGENTS.md');
const rows = routing.split('\n').filter(line => line.startsWith('| '))
  .map(line => line.slice(1, -1).split('|').map(cell => cell.trim()));
const table = rows.filter(row => row.length === 5 && row[0] !== 'Task');
const targets = new Map(rows.filter(row => row.length === 3 && row[2].startsWith('`{'))
  .map(([name, , json]) => [name, JSON.parse(json.slice(1, -1))]));

test('Mixed and Codex share the Astra lead and handoff, while keeping distinct build and review roles', () => {
  const assignments = role => table.filter(row => row[1] === role).map(row => row.slice(2, 4));
  assert.deepEqual(assignments('this session'), [['Astra', 'Astra']]);
  assert.deepEqual(assignments('architect'), [['Opus', 'Astra']]);
  assert.deepEqual(assignments('builder'), [['Opus', 'Astra']]);
  assert.deepEqual(assignments('worker'), [['Sonnet', 'Astra']]);
  assert.deepEqual(table.filter(row => row[0].startsWith('Code review')).map(row => row.slice(2, 4)),
    [['Astra + Neon', 'Astra'], ['Astra + Neon', 'Astra + Astra']]);
  const { providerInstanceId, model, options } = targets.get('Astra');
  assert.equal(providerInstanceId, 'codex');
  assert.equal(model, 'gpt-6.3-astra');
  assert.deepEqual(options, { reasoningEffort: 'high' });
  const handoffs = [...routing.matchAll(/`(\{"instanceId":.*?\})`/g)].map(m => JSON.parse(m[1]));
  assert.deepEqual(handoffs, [{ instanceId: providerInstanceId, model, options }]);
});

test('every Mixed and Codex assignment resolves to a dispatch target and an isolated role brief', () => {
  const sections = roles.split(/^## /m).slice(1).map(text => text.split('\n')[0]);
  for (const name of ['Every role', 'Full check', 'Code checks']) assert.ok(sections.includes(name), name);
  for (const [, role, mixed, codex] of table) {
    if (role !== 'this session') assert.ok(sections.includes(role), role);
    for (const name of [...mixed.split(' + '), ...codex.split(' + ')]) assert.ok(targets.has(name), name);
  }
});

test('the shipped rules still supply the hub settings', () => {
  assert.equal(parseMergeQueue(rules), 'batch');
  assert.equal(parseCheckSlots(rules), 1);
});
