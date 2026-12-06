// doctor: Node version, schema version, repo data, the pre-push hook, the vendored number check.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, copyFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { one } from './db.mjs';
import { git, validateRepoData } from './git.mjs';
import { context } from './context.mjs';
import { SCHEMA_VERSION } from './db.mjs';
import { Exit } from './util.mjs';

// S Stack's root, found from this file (lib/..), so it works from any clone.
export const sstackRoot = () => resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const MIN_NODE = [22, 13];

export function nodeOk(version = process.versions.node) {
  const [maj, min] = version.split('.').map(Number);
  return maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
}

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// The repo's copy of the number check must match S Stack's. --vendor copies it.
export function vendorCheck(src, dst, vendor) {
  const what = 'number check';
  if (!existsSync(src)) return { ok: false, what, detail: `S Stack's copy is not there yet (${src}). Update S Stack, then run \`sstack doctor --vendor\`.` };
  if (vendor) { mkdirSync(dirname(dst), { recursive: true }); copyFileSync(src, dst); }
  if (!existsSync(dst)) return { ok: false, what, detail: `No vendored copy at ${dst}. Run \`sstack doctor --vendor\` and commit it.` };
  if (sha256(src) !== sha256(dst)) return { ok: false, what, detail: `${dst} differs from S Stack's copy. Run \`sstack doctor --vendor\` and commit it.` };
  return { ok: true, what, detail: `${dst} matches S Stack's copy${vendor ? ' (copied now; commit it)' : ''}` };
}

export function doctor(opts) {
  const ctx = context(opts, { caller: false });
  const rows = [];
  const ok = (what, detail) => rows.push({ ok: true, what, detail });
  const fail = (what, detail) => rows.push({ ok: false, what, detail });

  if (nodeOk()) ok('node', `v${process.versions.node}`);
  else fail('node', `v${process.versions.node}; sstack needs 22.13 or later.`);

  const v = one(ctx.db, "SELECT value FROM meta WHERE key = 'schema_version'")?.value;
  if (Number(v) === SCHEMA_VERSION) ok('schema', `version ${v}`);
  else fail('schema', `version ${v ?? 'none'}; this sstack expects ${SCHEMA_VERSION}. Update S Stack, or run \`sstack init\`.`);

  const data = ctx.data;
  if (data.missing) fail('repo data', 'No .sstack/shared.json. Copy templates/shared.json from S Stack, edit it, and commit it on the default branch.');
  else {
    const problems = validateRepoData(data);
    if (problems.length) fail('repo data', `${data.where}: ${problems.join('; ')}`);
    else ok('repo data', `${data.where}: ${Object.keys(data.numbers).length} number kinds, ${Object.keys(data.areas).length} areas`);
    if (!data.check?.command) fail('check command', 'Set check.command in .sstack/shared.json.');
    if (data.check?.legacyLock) ok('legacy lock', `run-check also holds the mkdir lock at ${data.check.legacyLock}`);
  }

  const template = join(sstackRoot(), 'templates', 'pre-push');
  const hooksDir = resolve(ctx.cwd, git(ctx.cwd, ['rev-parse', '--git-path', 'hooks']).trim());
  const hook = join(hooksDir, 'pre-push');
  if (opts.hook && !existsSync(hook)) {
    mkdirSync(hooksDir, { recursive: true });
    copyFileSync(template, hook);
    chmodSync(hook, 0o755);
  }
  if (existsSync(hook) && readFileSync(hook, 'utf8').includes('check --push')) ok('pre-push hook', hook);
  else if (existsSync(hook)) fail('pre-push hook', `${hook} exists but does not run sstack. Add the lines from ${template} to it.`);
  else fail('pre-push hook', `Not installed. Run \`sstack doctor --hook\`.`);

  rows.push(vendorCheck(join(sstackRoot(), 'checks', 'number-collisions.mjs'), join(ctx.info.top, '.sstack', 'number-collisions.mjs'), !!opts.vendor));

  const text = rows.map((r) => `${r.ok ? 'ok  ' : 'FAIL'}  ${r.what}: ${r.detail}`).join('\n');
  if (rows.some((r) => !r.ok)) throw new Exit(4, text, { checks: rows });
  return { text, data: { checks: rows } };
}
