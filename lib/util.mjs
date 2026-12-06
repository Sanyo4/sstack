// Small helpers shared by every command.

// An expected way to stop: a message for the caller and an exit code.
// 0 done. 1 wrong usage or internal error. 2 no state file or repo not set up.
// 3 a clash, holder named. 4 a rule is broken, fix named.
export class Exit extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const now = () => new Date().toISOString();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const pollMs = () => Number(process.env.SSTACK_POLL_MS) || 2000;

// "%04d" -> 0159, "D-%d" -> D-452.
export function formatNumber(print, n) {
  return (print || '%d').replace(/%(0?)(\d*)d/, (_, zero, width) =>
    String(n).padStart(Number(width) || 0, zero ? '0' : ' '));
}

// "0159", "D-452", "452a" -> 452.
export function parseNumber(text) {
  const m = String(text).match(/(\d+)/);
  if (!m) throw new Exit(1, `${text} is not a number.`);
  return Number(m[1]);
}

// Paths match as written. Only * (one segment) and ** (any depth) are wildcards.
export function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export const shortTime = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : 'never');

// Plain text or Markdown table.
export function table(rows, cols, md) {
  if (!rows.length) return ['  (none)'];
  const cells = rows.map((r) => cols.map((c) => String(r[c] ?? '')));
  if (md) {
    return [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`,
      ...cells.map((r) => `| ${r.map((x) => x.replace(/\|/g, '\\|')).join(' | ')} |`)];
  }
  const w = cols.map((c, i) => Math.max(c.length, ...cells.map((r) => r[i].length)));
  const line = (r) => `  ${r.map((x, i) => x.padEnd(w[i])).join('  ')}`.trimEnd();
  return [line(cols), ...cells.map(line)];
}
