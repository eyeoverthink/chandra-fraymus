/**
 * Frozen gold sets. A suite's scenarios are generated from a seed; the first time a (suite, seed) is used its scenarios
 * are written to `<dir>/<suite>-seed<seed>.json` with their digest. Later runs check the regenerated scenarios against
 * that file: a generator change that alters the gold is refused ("drifted") instead of silently moving the goalposts,
 * and a hand-edited gold file is caught by re-hashing its own scenarios.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Canonical JSON (sorted keys) so a digest does not depend on key order. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
export const goldDigest = scenarios => createHash('sha256').update(canonicalJson(scenarios)).digest('hex');

const safe = s => String(s).replace(/[^a-z0-9_-]+/gi, '-').slice(0, 60);
export const goldPath = (dir, suite, seed) => path.join(dir, `${safe(suite)}-seed${Number(seed) >>> 0}.json`);

/** Write the gold file once. Returns { path, digest, frozen: true } the first time, frozen: false after. */
export function freezeGold({ dir, suite, seed, scenarios }) {
  const p = goldPath(dir, suite, seed), digest = goldDigest(scenarios);
  if (existsSync(p)) return { path: p, digest, frozen: false };
  mkdirSync(dir, { recursive: true });
  writeFileSync(p, JSON.stringify({ suite, seed, n: scenarios.length, digest, frozenAt: new Date().toISOString(), scenarios }, null, 1), 'utf8');
  return { path: p, digest, frozen: true };
}

/** ok: true = matches the frozen gold; false = drifted or tampered (reason says which); null = no gold frozen yet. */
export function checkGold({ dir, suite, seed, scenarios }) {
  const p = goldPath(dir, suite, seed), digest = goldDigest(scenarios);
  if (!existsSync(p)) return { ok: null, digest, reason: 'no gold frozen for this suite and seed' };
  let g;
  try { g = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { ok: false, digest, reason: `gold file unreadable: ${e.message}` }; }
  if (goldDigest(g.scenarios || []) !== g.digest) return { ok: false, digest, frozenDigest: g.digest, reason: 'gold file was edited: its scenarios no longer match its digest' };
  if (g.digest !== digest) return { ok: false, digest, frozenDigest: g.digest, reason: 'scenarios drifted from the frozen gold (the generator changed); freeze a new seed instead of editing the gold' };
  return { ok: true, digest, path: p };
}
