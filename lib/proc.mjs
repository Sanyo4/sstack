// Process facts: is a pid alive, is it still the same process, does its group still run.
import { spawnSync } from 'node:child_process';

function ps(pid) {
  const r = spawnSync('ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout.trim()) return null;
  const [stat, ...rest] = r.stdout.trim().split(/\s+/);
  return { zombie: stat.startsWith('Z'), started: rest.join(' ') };
}

export function startTime(pid) {
  return ps(pid)?.started ?? null;
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  const p = ps(pid);
  return p ? !p.zombie : true;
}

// Alive and the same process: a reused pid has another start time.
export function sameProcess(pid, started) {
  if (!pidAlive(pid)) return false;
  if (!started) return true;
  const s = startTime(pid);
  return s === null || s === started;
}

export function groupAlive(pgid) {
  if (!pgid) return false;
  try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
