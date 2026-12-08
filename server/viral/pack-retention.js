/**
 * Pack retention. Every trend pack leaves a 1080×1920 mp4, its captions and a folder of line WAVs under
 * DATA_DIR/viral/packs (up to 72 packs a day on a spinning disk). Each radar cycle runs one bounded sweep:
 *  - a pack (all files sharing one `pack-<slug>-<hash>` base) older than `keepDays` goes, and past the newest `keepMax`
 *    packs the oldest go too;
 *  - a pack a draft from the last `keepDays` points at is never deleted, nor one touched in the last `minAgeMs`
 *    (a render may be writing it right now);
 *  - a leftover `.work-*` folder (a render that died) older than `keepDays` goes;
 *  - at most `maxDeletes` entries per sweep, oldest first, so one cycle never does a huge sweep;
 *  - nothing outside the packs folder is touched: a symlinked packs folder is refused, symlinks inside it are skipped
 *    (never followed, never removed), every path is resolved and checked to stay inside, and names that are not a
 *    pack's or a work folder's are left alone.
 */
import { readdirSync, lstatSync, rmSync } from 'node:fs';
import { resolve, sep, basename } from 'node:path';

export const PACK_KEEP_DAYS = 3, PACK_KEEP_MAX = 200, PACK_SWEEP_MAX_DELETES = 50, PACK_MIN_AGE_MS = 3_600_000;
const DAY_MS = 86_400_000;

// make-pack.js names: <base>-lines/, <base>-9x16.mp4, <base>.srt|.vtt, and the cut-down's <base>-9x16-15s.mp4, <base>-15s.srt|.vtt
// (R7) and a pack on a song: <base>-song-15s.wav, <base>-cover.png, <base>-9x16-endcard.png, <base>.pack.json
const PACK_NAME = /^(pack-[a-z0-9-]+?-[0-9a-f]{8})(?:-lines|-\d+x\d+(?:-\d+s)?\.mp4|(?:-\d+s)?\.(?:srt|vtt)|-song-\d+s\.wav|-cover\.png|-\d+x\d+-endcard\.png|\.pack\.json)$/;
const WORK_NAME = /^\.work-[0-9a-f-]{1,40}$/;

/** The pack base a file or folder name belongs to, or null. */
export function packBase(name) { const m = PACK_NAME.exec(String(name)); return m ? m[1] : null; }

/**
 * @param dir        the packs folder
 * @param protect    iterable of video paths (or names) that drafts from the last keepDays point at; null = unknown,
 *                   and then nothing is deleted
 * @returns {{ deleted: string[], kept: number, skipped: string[], reason? }}
 */
export function sweepPacks({ dir, now = Date.now(), protect = [], keepDays = PACK_KEEP_DAYS, keepMax = PACK_KEEP_MAX,
  maxDeletes = PACK_SWEEP_MAX_DELETES, minAgeMs = PACK_MIN_AGE_MS, remove = p => rmSync(p, { recursive: true, force: true }) } = {}) {
  const out = { deleted: [], kept: 0, skipped: [] };
  if (!dir) return { ...out, reason: 'no packs folder' };
  if (protect == null) return { ...out, reason: 'the drafts could not be read; nothing deleted' };
  const root = resolve(dir);
  let st;
  try { st = lstatSync(root); } catch { return { ...out, reason: 'no packs folder yet' }; }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ...out, reason: 'the packs folder is a link or not a folder; nothing deleted' };
  const days = Number.isFinite(Number(keepDays)) && Number(keepDays) > 0 ? Number(keepDays) : PACK_KEEP_DAYS;
  const max = Number.isInteger(Number(keepMax)) && Number(keepMax) >= 1 ? Number(keepMax) : PACK_KEEP_MAX;
  const cap = Math.max(0, Math.min(1000, Number(maxDeletes) || 0));
  const cutoff = now - days * DAY_MS;

  const keep = new Set();
  for (const p of protect) { const b = packBase(basename(String(p ?? ''))); if (b) keep.add(b); }

  const groups = new Map(), work = [];
  let names;
  try { names = readdirSync(root); } catch (e) { return { ...out, reason: `the packs folder could not be read: ${e.message}` }; }
  for (const name of names) {
    const full = resolve(root, name);
    if (!full.startsWith(root + sep) || full.slice(root.length + 1).includes(sep)) { out.skipped.push(name); continue; }
    let s;
    try { s = lstatSync(full); } catch { continue; }
    if (s.isSymbolicLink()) { out.skipped.push(name); continue; }
    if (WORK_NAME.test(name) && s.isDirectory()) { work.push({ name, full, mtime: s.mtimeMs }); continue; }
    const base = packBase(name);
    if (!base) continue;
    const g = groups.get(base) || { base, entries: [], mtime: 0 };
    g.entries.push(full); g.mtime = Math.max(g.mtime, s.mtimeMs);
    groups.set(base, g);
  }

  const packs = [...groups.values()].sort((a, b) => b.mtime - a.mtime); // newest first
  const doomed = [];
  packs.forEach((g, i) => {
    if (keep.has(g.base) || now - g.mtime < minAgeMs) return;
    if (g.mtime < cutoff || i >= max) doomed.push({ mtime: g.mtime, entries: g.entries });
  });
  for (const w of work) if (w.mtime < cutoff) doomed.push({ mtime: w.mtime, entries: [w.full] });
  doomed.sort((a, b) => a.mtime - b.mtime); // oldest first

  let n = 0;
  for (const d of doomed) {
    if (n + d.entries.length > cap) break;
    for (const p of d.entries) {
      try { remove(p); out.deleted.push(basename(p)); n++; } catch (e) { out.skipped.push(`${basename(p)}: ${e.message}`); }
    }
  }
  out.kept = packs.length - new Set(out.deleted.map(packBase).filter(Boolean)).size;
  return out;
}
