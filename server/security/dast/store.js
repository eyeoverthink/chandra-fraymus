// Sandboxed dynamic verification (DAST), part 6: stored runs and which one still counts (2026-12-12).
//
// A run is stored with what it is bound to: the scan's code hash, the Node image id and the fixture hash (the dynamic
// section and the owner's fixture files), plus the sha256 of the exact copy the container got (tree hash). It counts
// only while all three still match: a scan of changed code, another image, or edited fixtures resets it, and the reset
// says which. Verdicts hold statuses, sizes, hashes and PHI span types: never a response body.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { db } from '../../db.js';
import { readDynamicConfig, dastImage } from './config.js';
import { verdictCounts, dynamicFindings } from './plan.js';

db.exec(`CREATE TABLE IF NOT EXISTS scan_dynamic_runs (id TEXT PRIMARY KEY, root TEXT NOT NULL, scan_id TEXT, code_hash TEXT, image TEXT,
  fixture_hash TEXT, tree_hash TEXT, by TEXT, via TEXT, reason TEXT, at INTEGER NOT NULL, ms INTEGER, status TEXT NOT NULL, termination TEXT,
  engine_id TEXT, verdicts TEXT, counts TEXT, cleanup TEXT, error TEXT, copied TEXT)`);
db.exec('CREATE INDEX IF NOT EXISTS scan_dynamic_runs_root ON scan_dynamic_runs (root, at)');

export const normRoot = r => resolve(String(r)).replace(/\\/g, '/').toLowerCase();
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

/** Store a run (status: complete | app-not-ready | ended-early | failed). Returns its id. */
export function saveDynamicRun(r) {
  const id = 'dyn-' + randomUUID().slice(0, 12);
  db.prepare(`INSERT INTO scan_dynamic_runs (id, root, scan_id, code_hash, image, fixture_hash, tree_hash, by, via, reason, at, ms, status, termination, engine_id, verdicts, counts, cleanup, error, copied)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, normRoot(r.root), r.scanId ?? null, r.codeHash ?? null, r.image ?? null, r.fixtureHash ?? null,
    r.treeHash ?? null, String(r.by ?? '').slice(0, 120), r.via == null ? null : String(r.via).slice(0, 60), String(r.reason ?? '').slice(0, 2000), r.at ?? Date.now(), r.ms ?? null,
    r.status, r.termination ?? null, r.engineId ?? null, JSON.stringify(r.verdicts || []), JSON.stringify(verdictCounts(r.verdicts || [])), JSON.stringify(r.cleanup || null),
    r.error ? String(r.error).slice(0, 600) : null, JSON.stringify(r.copied || null));
  return id;
}

const view = (row) => row && ({ id: row.id, root: row.root, scanId: row.scan_id, codeHash: row.code_hash, image: row.image, fixtureHash: row.fixture_hash, treeHash: row.tree_hash,
  by: row.by, via: row.via, reason: row.reason, at: row.at, ms: row.ms, status: row.status, termination: row.termination, engineId: row.engine_id,
  verdicts: parse(row.verdicts, []), ...parse(row.counts, { counts: {}, allVerified: false, routes: 0 }), cleanup: parse(row.cleanup, null), error: row.error, copied: parse(row.copied, null) });

export function getDynamicRun(id) { return view(db.prepare('SELECT * FROM scan_dynamic_runs WHERE id = ?').get(String(id))); }
export function listDynamicRuns(root, { limit = 20 } = {}) {
  return db.prepare('SELECT * FROM scan_dynamic_runs WHERE root = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(normRoot(root), Math.min(100, Math.max(1, limit))).map(view);
}

/**
 * The newest run of a folder and whether it still counts: { run, valid, reset } (run null when none). It counts only
 * when it completed and its code hash, image and fixture hash equal the latest scan's code hash, the configured image
 * and the fixture hash of the dynamic section as it is now.
 */
export function currentDynamic(root, { env = process.env } = {}) {
  const row = db.prepare('SELECT * FROM scan_dynamic_runs WHERE root = ? ORDER BY at DESC, rowid DESC LIMIT 1').get(normRoot(root));
  if (!row) return { run: null, valid: false, reset: null };
  const run = view(row);
  const scan = db.prepare('SELECT id, coverage FROM scan_runs WHERE root = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(normRoot(root));
  const codeHash = parse(scan?.coverage, null)?.codeHash ?? null;
  const img = dastImage(env);
  let fixtureHash = null, fixtureWhy = null;
  try { fixtureHash = readDynamicConfig(root).fixtureHash; } catch (e) { fixtureWhy = e.message; }
  const why = run.status !== 'complete' ? `the last dynamic run did not complete (${run.status}${run.error ? `: ${run.error}` : ''})`
    : !codeHash || codeHash !== run.codeHash ? `the code changed: the latest scan has code ${String(codeHash || 'none').slice(0, 12)}, the dynamic run probed code ${String(run.codeHash).slice(0, 12)}`
    : !img.ok || img.image !== run.image ? `the Node image changed: the run used ${String(run.image).slice(0, 19)}, the configured image is ${img.ok ? img.image.slice(0, 19) : 'not set'}`
    : fixtureWhy ? `the dynamic section can no longer be read (${fixtureWhy})`
    : fixtureHash !== run.fixtureHash ? 'the fixtures changed: the dynamic section or a fixture file differs from the one the run used'
    : null;
  return { run, valid: !why, reset: why ? { why } : null };
}

/** What the inventory, the findings list and the HIPAA rows show of the current run (or of its reset). */
export function dynamicBrief(root, opts = {}) {
  const cur = currentDynamic(root, opts);
  if (!cur.run) return null;
  const r = cur.run;
  return { runId: r.id, at: r.at, by: r.by, reason: r.reason, status: r.status, valid: cur.valid, reset: cur.reset, codeHash: r.codeHash, image: r.image, fixtureHash: r.fixtureHash,
    treeHash: r.treeHash, counts: r.counts, allVerified: cur.valid && r.allVerified, routes: r.routes, cleanup: r.cleanup,
    findings: cur.valid ? dynamicFindings(r.verdicts, { runId: r.id }) : [],
    verdicts: cur.valid ? r.verdicts.map(v => ({ key: v.key, file: v.file, line: v.line, method: v.method, path: v.path, staticState: v.staticState, verdict: v.verdict, why: v.why, proof: v.proof || null, probes: v.probes })) : [] };
}
