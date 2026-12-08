/**
 * Job ownership for the media job tables (music_jobs, worker_jobs).
 *
 * Why (R8 audit 2026-12-08, client 6): boot recovery marked every 'running' row 'interrupted by restart' whenever ANY
 * process opened the same data folder and imported the module — a second process (a render beside the server, a script)
 * closed a song that was still composing in the first, the row read `error` while it ran and kept the error text after
 * it completed. Now each row names the process that runs it (its PID), and recovery closes only rows whose process is
 * gone (or rows written before owners were recorded).
 */

/** This process, as written into a row's `owner` column. */
export const OWNER = String(process.pid);

/** Is the process that owns a row still running on this machine? An empty owner (a legacy row) counts as gone. */
export function ownerAlive(owner, { kill = (pid, sig) => process.kill(pid, sig) } = {}) {
  const pid = parseInt(owner, 10);
  if (!(pid > 0)) return false;
  if (pid === process.pid) return true;
  try { kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }   // EPERM: it exists, we may not signal it
}

/** Add the `owner` column to a table that predates it. Idempotent. */
export function ensureOwnerColumn(db, table) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes('owner')) db.exec(`ALTER TABLE ${table} ADD COLUMN owner TEXT`);
}

/**
 * Close the rows a dead process left open: `states` are the open states; `set` the SQL assignment for a closed row
 * (bound to `args`). Rows owned by a live process (this one included) are left alone. Returns how many were closed.
 */
export function closeOrphans(db, table, { stateCol = 'state', states = ['running'], set, args = [], alive = ownerAlive } = {}) {
  const rows = db.prepare(`SELECT id, owner FROM ${table} WHERE ${stateCol} IN (${states.map(() => '?').join(', ')})`).all(...states);
  let n = 0;
  const upd = db.prepare(`UPDATE ${table} SET ${set} WHERE id = ? AND ${stateCol} IN (${states.map(() => '?').join(', ')})`);
  for (const r of rows) if (!alive(r.owner)) n += upd.run(...args, r.id, ...states).changes;
  return n;
}
