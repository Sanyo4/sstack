// The old mkdir lock (design section 13). A folder made with mkdir, with a file `pid` inside
// holding the holder's pid. A lock whose pid is dead is stale and anyone may clear it.
// run-check holds it while it holds a slot, so sessions outside the pilot still see one check at a time.
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pidAlive } from './proc.mjs';
import { sleep } from './util.mjs';

// A folder with no pid file this old is a holder that died between mkdir and writing its pid.
const NO_PID_GRACE_MS = 60000;

function readPid(path) {
  try { return Number.parseInt(readFileSync(join(path, 'pid'), 'utf8').trim(), 10) || null; } catch { return null; }
}

function ageMs(path) {
  try { return Date.now() - statSync(path).mtimeMs; } catch { return 0; }
}

export async function acquireLegacyLock(path, pid, { poll, log }) {
  mkdirSync(dirname(path), { recursive: true });
  let told = false;
  for (;;) {
    try {
      mkdirSync(path);
      writeFileSync(join(path, 'pid'), `${pid}\n`);
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const holder = readPid(path);
    const stale = holder ? !pidAlive(holder) : ageMs(path) > NO_PID_GRACE_MS;
    if (stale && readPid(path) === holder) {
      rmSync(path, { recursive: true, force: true });
      log(`Cleared a stale legacy lock at ${path} (pid ${holder ?? 'none'} is dead).`);
      continue;
    }
    if (!told) { log(`Waiting for a check slot: the legacy lock ${path} is held by pid ${holder ?? 'unknown'}. The check slot stays held.`); told = true; }
    await sleep(poll);
  }
}

// Removes the lock only while it still holds our own pid.
export function releaseLegacyLock(path, pid) {
  if (readPid(path) === pid) rmSync(path, { recursive: true, force: true });
}
