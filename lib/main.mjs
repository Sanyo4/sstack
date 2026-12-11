// Argument parsing and dispatch. Exit codes: 0 done, 1 usage or internal error,
// 2 no state file or repo not set up, 3 a clash (holder named), 4 a rule broken (fix named).
import { Exit } from './util.mjs';
import { init, sessionStart, sessionPause, sessionDone } from './cmd-setup.mjs';
import { claim, release, grant, who } from './cmd-claims.mjs';
import { take, numberImport, numberVoid } from './cmd-numbers.mjs';
import { check } from './cmd-check.mjs';
import { runCheck, checkResult } from './cmd-run-check.mjs';
import { queueEnter, queueWait, queueTurn, queueBatch, queueDone, queueLeave, queueOrder } from './cmd-queue.mjs';
import { status, catchup } from './cmd-status.mjs';
import { doctor } from './cmd-doctor.mjs';
import { openDb } from './db.mjs';

const VALUE = new Set(['C', 'session', 'as', 'thread', 'lead', 'runtime', 'note', 'to', 'reason', 'for', 'pr', 'after', 'sha']);
const REPEAT = new Set(['pr']); // given twice or more, the value is a list
const BOOL = new Set(['json', 'hub', 'all', 'push', 'md', 'vendor', 'hook', 'help']);

export function parseArgs(argv) {
  const pos = [];
  const opts = {};
  let rest = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest = argv.slice(i + 1); break; }
    const m = a.match(/^(?:-(C)|--([a-z-]+))(?:=(.*))?$/);
    if (!m) { pos.push(a); continue; }
    const key = m[1] || m[2];
    if (VALUE.has(key)) {
      const v = m[3] ?? argv[++i];
      if (v === undefined) throw new Exit(1, `${a} needs a value.`);
      opts[key] = REPEAT.has(key) && key in opts ? [opts[key], v].flat() : v;
    } else if (BOOL.has(key) && m[3] === undefined) opts[key] = true;
    else throw new Exit(1, `Unknown option ${a}. Run \`sstack help\`.`);
  }
  return { pos, opts, rest };
}

export const USAGE = `sstack: shared state for parallel sessions on one machine.

  sstack init
  sstack session start <name> [--thread T] [--lead L] [--runtime R] [--hub]
  sstack session pause [--note "..."]
  sstack session done
  sstack claim <area or path>... [--note "..."]
  sstack release <area>... | --all
  sstack release <area>... --session <name> --reason "<why>"     (hub only)
  sstack grant <area> --to <session> --note "<who merges first>"  (hub only)
  sstack who <path or area>
  sstack take <kind> [--for <session>] [--note "..."]           (--for another session: hub only)
  sstack number import <kind> <n> --for <session>                (hub only)
  sstack number void <kind> <n>                                  (owner or hub)
  sstack check [--push]
  sstack run-check [-- <command>]
  sstack check-result [--sha <sha>]
  sstack queue enter --pr <n> [--after <m>]
  sstack queue wait --pr <n>
  sstack queue turn --pr <n>
  sstack queue batch
  sstack queue done --pr <n> [--pr <m>]...
  sstack queue leave --pr <n>
  sstack queue order --pr <n> --after <m>                        (hub only)
  sstack catchup
  sstack status [--md]
  sstack doctor [--vendor] [--hook]

Every command takes -C <dir>, --session <name> (or --as <name>) and --json.
Exit codes: 0 done, 1 usage or internal error, 2 no state file or repo not set up,
3 a clash (holder named), 4 a rule broken (fix named).`;

const COMMANDS = {
  init: (o) => init(o),
  'session start': (o, a) => sessionStart(o, a[0]),
  'session pause': (o) => sessionPause(o),
  'session done': (o) => sessionDone(o),
  claim: (o, a) => claim(o, a),
  release: (o, a) => release(o, a),
  grant: (o, a) => grant(o, a),
  who: (o, a) => who(o, a),
  take: (o, a) => take(o, a),
  'number import': (o, a) => numberImport(o, a),
  'number void': (o, a) => numberVoid(o, a),
  check: (o) => check(o),
  'run-check': (o, a, rest) => runCheck(o, rest),
  'check-result': (o) => checkResult(o),
  'queue enter': (o) => queueEnter(o),
  'queue wait': (o) => queueWait(o),
  'queue turn': (o) => queueTurn(o),
  'queue batch': (o) => queueBatch(o),
  'queue done': (o) => queueDone(o),
  'queue leave': (o) => queueLeave(o),
  'queue order': (o) => queueOrder(o),
  catchup: (o) => catchup(o),
  status: (o) => status(o),
  doctor: (o) => doctor(o),
};
const GROUPS = new Set(['session', 'number', 'queue']);
export const COMMAND_NAMES = Object.keys(COMMANDS);

export async function main(argv) {
  let json = argv.includes('--json');
  try {
    const { pos, opts, rest } = parseArgs(argv);
    json = !!opts.json;
    if (opts.help || !pos.length || ['help', '-h'].includes(pos[0])) { process.stdout.write(`${USAGE}\n`); return 0; }
    const name = GROUPS.has(pos[0]) ? `${pos[0]} ${pos[1] ?? ''}`.trim() : pos[0];
    const args = pos.slice(GROUPS.has(pos[0]) ? 2 : 1);
    const handler = COMMANDS[name];
    if (!handler) throw new Exit(1, `Unknown command: ${name}. Run \`sstack help\`.`);
    if (name !== 'init') openDb().close(); // every command but init needs the state file (exit 2)
    const result = (await handler(opts, args, rest)) || {};
    if (json) process.stdout.write(`${JSON.stringify(result.data ?? {}, null, 2)}\n`);
    else if (result.text) process.stdout.write(`${result.text}\n`);
    return result.code ?? 0;
  } catch (e) {
    if (e instanceof Exit) {
      if (json) process.stdout.write(`${JSON.stringify({ error: e.message, exit: e.code, ...(e.data || {}) }, null, 2)}\n`);
      else process.stderr.write(`${e.message}\n`);
      return e.code;
    }
    process.stderr.write(`sstack: internal error: ${e?.stack || e}\n`);
    return 1;
  }
}
