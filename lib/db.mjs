// The state file: one SQLite file, WAL, synchronous=FULL, 5 s busy timeout.
// Every write is one BEGIN IMMEDIATE transaction (see tx below).
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Exit } from './util.mjs';

export const SCHEMA_VERSION = 2;

export const stateDir = () => process.env.SSTACK_STATE_DIR || join(homedir(), '.sstack-state');
export const statePath = () => join(stateDir(), 'state.db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS repos(id INTEGER PRIMARY KEY, key TEXT UNIQUE, common_dir TEXT, default_branch TEXT, added_at TEXT);
CREATE TABLE IF NOT EXISTS sessions(id INTEGER PRIMARY KEY, repo_id INT, name TEXT, thread TEXT, lead_thread TEXT,
  runtime TEXT, role TEXT CHECK(role IN ('session','hub')),
  state TEXT CHECK(state IN ('active','paused','done')),
  note TEXT, started_at TEXT, last_seen_at TEXT, ended_at TEXT,
  auto INT DEFAULT 0, -- 1: made up by the push check for a branch no session owned; session start may take its branch
  UNIQUE(repo_id, name));
CREATE TABLE IF NOT EXISTS branches(id INTEGER PRIMARY KEY, repo_id INT, session_id INT, branch TEXT, worktree TEXT, pr INT,
  state TEXT CHECK(state IN ('open','merged','closed','gone')),
  checked_at TEXT, added_at TEXT, ended_at TEXT,
  role_of INT, -- a role's branch: the id of its session's branch it is built on; NULL for a session's own branch
  UNIQUE(repo_id, branch));
CREATE TABLE IF NOT EXISTS claims(id INTEGER PRIMARY KEY, repo_id INT, area TEXT,
  mode TEXT CHECK(mode IN ('one','many')), branch_id INT, session_id INT,
  granted_by INT, note TEXT, taken_at TEXT, released_at TEXT, release_reason TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS claims_one_holder ON claims(repo_id, area)
  WHERE released_at IS NULL AND granted_by IS NULL AND mode = 'one';
CREATE UNIQUE INDEX IF NOT EXISTS claims_once_per_session ON claims(repo_id, area, session_id)
  WHERE released_at IS NULL;
CREATE TABLE IF NOT EXISTS numbers(repo_id INT, kind TEXT, n INT, label TEXT, session_id INT, branch TEXT,
  source TEXT CHECK(source IN ('taken','imported','seen')),
  state TEXT CHECK(state IN ('held','landed','void')),
  note TEXT, taken_at TEXT, PRIMARY KEY(repo_id, kind, n));
CREATE TABLE IF NOT EXISTS queue(id INTEGER PRIMARY KEY, repo_id INT, pr INT, branch_id INT, session_id INT, after_pr INT,
  state TEXT CHECK(state IN ('waiting','turn','stalled','merged','left')),
  entered_at TEXT, turn_at TEXT, beat_at TEXT, checked_at TEXT, ended_at TEXT,
  files TEXT); -- JSON list of the files the PR changes; NULL when unknown, and unknown overlaps every PR
CREATE UNIQUE INDEX IF NOT EXISTS queue_one_entry ON queue(repo_id, pr) WHERE state IN ('waiting','turn','stalled');
CREATE TABLE IF NOT EXISTS slots(slot INT PRIMARY KEY, repo_id INT, session_id INT, cwd TEXT, head_sha TEXT, command TEXT,
  pid INT, pid_started TEXT, pgid INT, started_at TEXT, deadline_at TEXT);
CREATE TABLE IF NOT EXISTS slot_waiters(id INTEGER PRIMARY KEY AUTOINCREMENT, pid INT, pid_started TEXT, repo_id INT, since TEXT);
CREATE TABLE IF NOT EXISTS checks(id INTEGER PRIMARY KEY, repo_id INT, head_sha TEXT, dirty INT, command TEXT,
  exit_code INT, started_at TEXT, ended_at TEXT, session_id INT, log_path TEXT);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, at TEXT, repo_id INT, session_id INT, command TEXT, detail TEXT);
`;

export function openDb({ create = false } = {}) {
  const path = statePath();
  if (!create && !existsSync(path)) {
    throw new Exit(2, `No state file at ${path}. Run \`sstack init\` in a repo to start one.`);
  }
  mkdirSync(stateDir(), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = FULL');
  if (create) {
    db.exec('PRAGMA journal_mode = WAL');
    tx(db, () => {
      db.exec(SCHEMA);
      db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    });
  }
  // An older tool never writes to a newer schema: tx() refuses and names the update.
  const v = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value);
  if (v > SCHEMA_VERSION) db.newerSchema = v;
  // A state file made before a column existed gets it. sessions.auto: the sessions the push check made
  // up (their note says so) get the mark in the same transaction. branches.role_of: none yet.
  else {
    const added = [
      ['sessions', 'auto', 'INT DEFAULT 0', "UPDATE sessions SET auto = 1 WHERE note = 'registered by the push check'"],
      ['branches', 'role_of', 'INT', null],
      ['queue', 'files', 'TEXT', null],
    ];
    const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
    for (const [table, col, type, fill] of added) {
      if (has(table, col)) continue;
      tx(db, () => {
        if (has(table, col)) return;
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
        if (fill) db.exec(fill);
      });
    }
    migrateQueue(db);
  }
  return db;
}

// Schema 2: a queue entry belongs to its PR's own head branch, one live entry per branch, and several
// PRs may hold a turn at once (the turn rule lives in advanceQueue, cmd-queue.mjs). An entry that
// shares its branch with another live entry and is not that branch's PR loses the branch: queue done
// finds its branch by the PR's head on GitHub.
function migrateQueue(db) {
  const has = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  if (!has('queue_one_turn') && has('queue_one_per_branch')) return;
  tx(db, () => {
    db.exec(`UPDATE queue SET branch_id = NULL WHERE ${LIVE} AND branch_id IS NOT NULL
      AND pr IS NOT (SELECT b.pr FROM branches b WHERE b.id = queue.branch_id)
      AND EXISTS (SELECT 1 FROM queue o WHERE o.branch_id = queue.branch_id AND o.id != queue.id AND o.${LIVE})`);
    db.exec('DROP INDEX IF EXISTS queue_one_turn');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS queue_one_per_branch ON queue(branch_id) WHERE ${LIVE} AND branch_id IS NOT NULL`);
    db.exec(`UPDATE meta SET value = '${SCHEMA_VERSION}' WHERE key = 'schema_version' AND CAST(value AS INT) < ${SCHEMA_VERSION}`);
  });
}
const LIVE = "state IN ('waiting','turn','stalled')";

const nz = (v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);
export const one = (db, sql, ...p) => db.prepare(sql).get(...p.map(nz));
export const all = (db, sql, ...p) => db.prepare(sql).all(...p.map(nz));
// Every write goes through run(), and run() refuses to write outside a transaction
// (isTransaction is undefined on Node versions without it; then the rule rests on tx() alone).
export const run = (db, sql, ...p) => {
  if (db.isTransaction === false) throw new Error(`write outside a transaction: ${sql.trim().split('\n')[0]}`);
  return db.prepare(sql).run(...p.map(nz));
};

// One write = one BEGIN IMMEDIATE transaction. Anything thrown inside rolls it back,
// so a clash or a crash leaves nothing half written.
export function tx(db, fn, name) {
  if (db.newerSchema) {
    throw new Exit(1, `The state file is schema ${db.newerSchema}; this sstack knows ${SCHEMA_VERSION} and will not write to it. Update S Stack: git -C ~/.sstack pull.`);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (name && process.env.SSTACK_TEST_HOLD_TX === name) holdForTest();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
}

// Test hook: SSTACK_TEST_HOLD_TX=<write name> makes that write stop just before COMMIT
// and touch SSTACK_TEST_HOLD_MARKER, so a test can kill -9 the process mid-transaction.
function holdForTest() {
  writeFileSync(process.env.SSTACK_TEST_HOLD_MARKER, String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
}
