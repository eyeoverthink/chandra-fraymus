/**
 * Chandra Library, kept current in Project NOMAD by itself (2026-12-02).
 *
 * The book (scripts/build-chandra-zim.mjs) collects Chandra's finished, checked output. Placing it in NOMAD used to
 * be five operator steps. This does them on a timer, only when the book's content changed:
 *
 *   1. collect (no write) → content signature; unchanged since the last placement → skip, nothing built
 *   2. build the ZIM (libzim)
 *   3. copy it to fraymus-home over SSH, into a dated scratch folder
 *   4. inside NOMAD's WSL distro: check its SHA-256, copy beside the target, rename into the library (atomic, so
 *      kiwix-serve never reads a half-written file), move older Chandra editions out of the library (kept, not
 *      deleted), remove the scratch folder
 *   5. NOMAD's own POST /api/zim/rescan-library
 *   6. read the book's main page back from Kiwix and compare the signature stamped in it: proof Kiwix serves this
 *      build, not an older file it still holds open
 *
 * A run that fails at any step is recorded with the step and the reason; the next run tries again. Nothing on
 * fraymus-home is deleted except the scratch folder this module made.
 *
 * Env: CHANDRA_LIBRARY_SYNC (0 = off; on when an SSH host is known), CHANDRA_LIBRARY_SSH (default OFFLINE_WIKI_SSH),
 * CHANDRA_LIBRARY_DISTRO (NOMAD), CHANDRA_LIBRARY_ZIM_DIR (/opt/project-nomad/storage/zim),
 * CHANDRA_LIBRARY_SYNC_MS (6 h between checks), NOMAD_ADMIN_URL / NOMAD_KIWIX_URL (see external-senses, kiwix-http).
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db.js';
import { kiwixHttpConfig } from './kiwix-http.js';
import { nomadAdminUrl } from '../intelligence/external-senses.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BOOK_NAME = /^chandra_en_library_\d{4}-\d{2}$/;
const SHA = /^[0-9a-f]{64}$/;
const HOST = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/;

export function syncConfig(env = process.env) {
  const ssh = env.CHANDRA_LIBRARY_SSH || env.OFFLINE_WIKI_SSH || '';
  const kiwix = kiwixHttpConfig(env);
  const admin = nomadAdminUrl(env);
  const on = env.CHANDRA_LIBRARY_SYNC !== '0' && HOST.test(ssh) && kiwix.ready && !!admin;
  return {
    on,
    why: on ? null : env.CHANDRA_LIBRARY_SYNC === '0' ? 'turned off (CHANDRA_LIBRARY_SYNC=0)'
      : !HOST.test(ssh) ? 'no SSH host for fraymus-home (CHANDRA_LIBRARY_SSH)'
      : !kiwix.ready ? 'NOMAD_KIWIX_URL is not set' : 'NOMAD admin address unknown',
    ssh,
    distro: env.CHANDRA_LIBRARY_DISTRO || 'NOMAD',
    zimDir: env.CHANDRA_LIBRARY_ZIM_DIR || '/opt/project-nomad/storage/zim',
    kiwix: kiwix.base,
    admin,
    everyMs: Math.max(10 * 60_000, Number(env.CHANDRA_LIBRARY_SYNC_MS) || 6 * 3600_000),
  };
}

/** Whether a run should build and place, given the last placed signature and the current one. Pure. */
export function decide({ signature, lastPlaced, force = false }) {
  if (force) return { build: true, reason: 'forced' };
  if (!lastPlaced) return { build: true, reason: 'never placed by this sync' };
  if (lastPlaced !== signature) return { build: true, reason: 'the book changed' };
  return { build: false, reason: 'unchanged since the last placement' };
}

/** The script run as root inside NOMAD's distro. Values are checked before they get here; it checks the hash itself. */
export const PLACE_SCRIPT = [
  'set -e',
  'GOT=$(sha256sum "$SRC" | cut -d" " -f1)',
  '[ "$GOT" = "$EXPECT" ] || { echo "HASH MISMATCH $GOT"; exit 3; }',
  'DST="$ZIMDIR/$NAME.zim"',
  'cp "$SRC" "$DST.tmp" && chmod 644 "$DST.tmp" && mv -f "$DST.tmp" "$DST"',
  'mkdir -p /root/chandra-library-retired',
  'for f in "$ZIMDIR"/chandra_en_library_*.zim; do [ "$f" = "$DST" ] || [ ! -e "$f" ] || { mv -f "$f" /root/chandra-library-retired/; echo "RETIRED $(basename "$f")"; }; done',
  'rm -rf "$SCRATCH"',
  'echo "PLACED $(sha256sum "$DST" | cut -d" " -f1) $(stat -c %s "$DST")"',
  '',
].join('\n');

/** The placement script's last lines → what happened. Pure. */
export function parsePlaceOutput(text) {
  const lines = String(text || '').split(/\r?\n/);
  const placed = lines.map(l => l.match(/^PLACED ([0-9a-f]{64}) (\d+)$/)).find(Boolean);
  const mismatch = lines.map(l => l.match(/^HASH MISMATCH ([0-9a-f]{64})/)).find(Boolean);
  return {
    placed: !!placed, sha256: placed?.[1] || null, bytes: placed ? Number(placed[2]) : null,
    mismatch: mismatch?.[1] || null,
    retired: lines.map(l => l.match(/^RETIRED (\S+)$/)?.[1]).filter(Boolean),
  };
}

/** The signature Kiwix serves in the book's main page, or null. Pure. */
export const servedSignature = html => String(html || '').match(/<meta name="chandra-signature" content="([0-9a-f]{64})">/)?.[1] || null;

function ensureTable(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS chandra_library_syncs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, finished_at INTEGER,
    status TEXT NOT NULL, step TEXT, reason TEXT, signature TEXT, name TEXT, pages INTEGER, bytes INTEGER,
    sha256 TEXT, detail TEXT)`);
}

/**
 * The sync with its outside world passed in, so tests run it against stand-ins:
 * collect() → {name, pages, counts, signature}; build() → {name, zim, bytes, sha256, signature, pages, counts};
 * stage(zim, scratch) copies the file; place({…}) → script output; rescan() → NOMAD's answer; served(name) → html.
 */
export function createLibrarySync({ d = db, cfg = syncConfig(), collect, build, stage, place, rescan, served, clock = Date.now, log = console } = {}) {
  ensureTable(d);
  let running = null;
  const lastPlaced = () => d.prepare("SELECT signature FROM chandra_library_syncs WHERE status = 'placed' ORDER BY id DESC LIMIT 1").get()?.signature || null;

  async function runOnce({ force = false } = {}) {
    const started = clock();
    const row = d.prepare("INSERT INTO chandra_library_syncs (started_at, status, step) VALUES (?, 'running', 'collect')").run(started);
    const id = row.lastInsertRowid;
    const set = (fields) => {
      const keys = Object.keys(fields);
      d.prepare(`UPDATE chandra_library_syncs SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map(k => fields[k]), id);
    };
    let step = 'collect';
    try {
      const c = await collect();
      set({ signature: c.signature, name: c.name, pages: c.pages });
      const choice = decide({ signature: c.signature, lastPlaced: lastPlaced(), force });
      if (!choice.build) {
        set({ status: 'skipped', step: null, reason: choice.reason, finished_at: clock() });
        return { id, status: 'skipped', reason: choice.reason, signature: c.signature, pages: c.pages };
      }
      step = 'build'; set({ step });
      const b = await build();
      if (!BOOK_NAME.test(b.name) || !SHA.test(b.sha256)) throw new Error(`the builder returned an unexpected name or hash (${b.name})`);
      set({ signature: b.signature, name: b.name, pages: b.pages, bytes: b.bytes, sha256: b.sha256 });
      const scratch = `${new Date(started).toISOString().slice(0, 10)}-chandra-library-sync`;
      step = 'copy'; set({ step });
      await stage(b.zim, scratch);
      step = 'place'; set({ step });
      const out = parsePlaceOutput(await place({ name: b.name, sha256: b.sha256, scratch }));
      if (out.mismatch) throw new Error(`the copy on fraymus-home has a different SHA-256 (${out.mismatch.slice(0, 12)}…) — not placed`);
      if (!out.placed || out.sha256 !== b.sha256) throw new Error('the placement script did not confirm the book');
      step = 'rescan'; set({ step });
      const r = await rescan();
      step = 'verify'; set({ step });
      const got = servedSignature(await served(b.name));
      if (got !== b.signature) throw new Error(got ? 'Kiwix still serves an older build of the book' : 'Kiwix does not serve the book\'s main page');
      const detail = JSON.stringify({ reason: choice.reason, counts: b.counts, retired: out.retired, rescan: r });
      set({ status: 'placed', step: null, reason: choice.reason, finished_at: clock(), detail });
      log.log?.(`[chandra-library] placed ${b.name}: ${b.pages} pages, ${(b.bytes / 1e6).toFixed(1)} MB (${choice.reason})`);
      return { id, status: 'placed', reason: choice.reason, name: b.name, pages: b.pages, bytes: b.bytes, counts: b.counts, retired: out.retired, rescan: r };
    } catch (e) {
      set({ status: 'failed', step, reason: String(e.message).slice(0, 500), finished_at: clock() });
      log.warn?.(`[chandra-library] ${step} failed: ${e.message}`);
      return { id, status: 'failed', step, reason: e.message };
    }
  }

  return {
    /** Single flight: a call while a run is going returns that run. */
    sync(opts = {}) {
      if (!running) running = runOnce(opts).finally(() => { running = null; });
      return running;
    },
    get busy() { return !!running; },
    history(limit = 10) {
      return d.prepare('SELECT * FROM chandra_library_syncs ORDER BY id DESC LIMIT ?').all(Math.min(100, Math.max(1, limit)))
        .map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
    },
    lastPlaced,
  };
}

// ── the live wiring ──────────────────────────────────────────────────────────────────────────────────────────────

function run(cmd, args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolveRun, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill(); reject(new Error(`${cmd} timed out after ${timeoutMs / 1000} s`)); }, timeoutMs);
    p.stdout.on('data', c => { out += c; });
    p.stderr.on('data', c => { err += c; });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => {
      clearTimeout(t);
      if (code === 0) resolveRun(out);
      else reject(Object.assign(new Error(`${cmd} exited ${code}: ${(err || out).trim().slice(-300)}`), { stdout: out }));
    });
  });
}
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];

export function liveDeps(cfg = syncConfig()) {
  const wsl = (...cmd) => run('ssh', [...SSH_OPTS, cfg.ssh, ['wsl', '-d', cfg.distro, '-u', 'root', '--', ...cmd].join(' ')], { timeoutMs: 300_000 });
  const book = () => import('../../scripts/build-chandra-zim.mjs');
  const openDb = async () => { const { default: Database } = await import('better-sqlite3'); return new Database(join(ROOT, 'data', 'chandra.db'), { readonly: true }); };
  return {
    async collect() {
      const { buildBook } = await book(); const rdb = await openDb();
      try { return buildBook({ db: rdb, dryRun: true }); } finally { rdb.close(); }
    },
    async build() {
      const { buildBook } = await book(); const rdb = await openDb();
      try { return buildBook({ db: rdb }); } finally { rdb.close(); }
    },
    async stage(zim, scratch) {
      if (!/^[\w.-]+$/.test(scratch)) throw new Error('bad scratch folder name');
      const script = join(ROOT, 'data', 'zim', 'place-chandra-library.sh');
      mkdirSync(dirname(script), { recursive: true });
      writeFileSync(script, PLACE_SCRIPT);
      await wsl('mkdir', '-p', `/mnt/d/Scratch/${scratch}`);
      for (const f of [zim, script]) await run('scp', ['-q', ...SSH_OPTS, f, `${cfg.ssh}:D:/Scratch/${scratch}/`], { timeoutMs: 600_000 });
    },
    async place({ name, sha256, scratch }) {
      if (!BOOK_NAME.test(name) || !SHA.test(sha256) || !/^[\w.-]+$/.test(scratch)) throw new Error('refusing unchecked values');
      const dir = `/mnt/d/Scratch/${scratch}`;
      try {
        return await wsl('env', `EXPECT=${sha256}`, `NAME=${name}`, `SRC=${dir}/${name}.zim`, `ZIMDIR=${cfg.zimDir}`, `SCRATCH=${dir}`, 'bash', `${dir}/place-chandra-library.sh`);
      } catch (e) { if (e.stdout && /HASH MISMATCH/.test(e.stdout)) return e.stdout; throw e; }
    },
    async rescan() {
      const r = await fetch(`${cfg.admin}/api/zim/rescan-library`, { method: 'POST', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(120_000) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`NOMAD answered ${r.status} to the rescan`);
      return body;
    },
    async served(name) {
      const r = await fetch(`${cfg.kiwix}/content/${name}/index`, { signal: AbortSignal.timeout(30_000) });
      return r.ok ? r.text() : '';
    },
  };
}

let live = null, timer = null, firstTimer = null;
function liveSync() {
  const cfg = syncConfig();
  if (!live) live = createLibrarySync({ cfg, ...liveDeps(cfg) });
  return { cfg, sync: live };
}

export function startLibrarySync() {
  const { cfg, sync } = liveSync();
  if (!cfg.on || timer) return { on: cfg.on, why: cfg.why };
  const tick = () => { sync.sync().catch(e => console.warn(`[chandra-library] ${e.message}`)); };
  firstTimer = setTimeout(tick, 10 * 60_000); firstTimer.unref?.();
  timer = setInterval(tick, cfg.everyMs); timer.unref?.();
  return { on: true, everyMs: cfg.everyMs };
}
export function stopLibrarySync() {
  clearTimeout(firstTimer); clearInterval(timer); firstTimer = timer = null;
}

export function installLibrarySyncRoutes(app) {
  app.get('/api/chandra-library', (req, res, next) => {
    try {
      const { cfg, sync } = liveSync();
      res.json({ on: cfg.on, why: cfg.why, everyMs: cfg.everyMs, busy: sync.busy, lastPlacedSignature: sync.lastPlaced(), runs: sync.history(Number(req.query.limit) || 10) });
    } catch (e) { next(e); }
  });
  app.post('/api/chandra-library/sync', async (req, res, next) => {
    try {
      const { cfg, sync } = liveSync();
      if (!cfg.on) return res.status(409).json({ error: `the Library sync is off: ${cfg.why}` });
      res.json(await sync.sync({ force: req.body?.force === true }));
    } catch (e) { next(e); }
  });
}
