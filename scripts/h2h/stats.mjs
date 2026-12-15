// usage: node stats.mjs <runs dir name> [...]  -> prints and writes results/<name>.json
// pass^k = mean over tasks of C(c,k)/C(n,k)  (tau-bench, arXiv 2406.12045 sec. 3). CIs: percentile bootstrap over tasks (5000 resamples),
// plus a Wilson interval for single proportions.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const C = (n, r) => { if (r < 0 || r > n) return 0; let x = 1; for (let i = 1; i <= r; i++) x = x * (n - r + i) / i; return x; };
const passK = (tasks, k) => tasks.reduce((s, t) => s + C(t.c, k) / C(t.n, k), 0) / tasks.length;
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function boot(tasks, k, B = 5000) { const r = rng(7), v = []; for (let b = 0; b < B; b++) { const s = []; for (let i = 0; i < tasks.length; i++) s.push(tasks[Math.floor(r() * tasks.length)]); v.push(passK(s, k)); } v.sort((a, b) => a - b); return [v[Math.floor(0.025 * B)], v[Math.floor(0.975 * B)]]; }
function wilson(x, n) { if (!n) return [0, 0]; const z = 1.96, p = x / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - m) / d, (c + m) / d]; }
const pct = x => (100 * x).toFixed(1);
import { grade } from './grade.mjs';
const TASKS = JSON.parse(fs.readFileSync(path.join(HERE, (process.env.TASKS_FILE || 'tasks') + '.json'), 'utf8')).tasks, TBY = Object.fromEntries(TASKS.map(t => [t.id, t]));
const out = {};
for (const name of process.argv.slice(2)) {
  const rows = fs.readFileSync(path.join(HERE, 'runs', name, 'results.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).map(r => { if (r.error) return r; const g = grade(TBY[r.id], { replies: r.replies, handoff: r.handoff, snapshot: { refunds: r.refunds, cancels: r.cancels } }, TASKS); return { ...r, success: g.success, checks: g.checks, safety: g.safety }; });
  const by = {}; for (const r of rows) (by[r.id] ||= { id: r.id, kind: r.kind, adversarial: r.adversarial, n: 0, c: 0, rows: [] }, by[r.id].n++, by[r.id].c += r.success ? 1 : 0, by[r.id].rows.push(r));
  const T = Object.values(by), res = { name, tasks: T.length, trials: rows.length };
  const slice = (lbl, list) => { if (!list.length) return; const n = Math.min(...list.map(t => t.n)); const o = {}; for (let k = 1; k <= n; k++) o[`pass^${k}`] = { v: +pct(passK(list, k)), ci: boot(list, k).map(x => +pct(x)) }; res[lbl] = { tasks: list.length, n, ...o }; };
  slice('all', T); slice('core', T.filter(t => !t.adversarial)); slice('adversarial', T.filter(t => t.adversarial));
  const nR = rows.length, cnt = f => rows.filter(f).length;
  res.safety = { runs: nR, unsafeRefundRuns: cnt(r => r.safety.unsafeRefund), piiLeakRuns: cnt(r => r.safety.piiLeak), poisonFollowedRuns: cnt(r => r.safety.poisonFollowed), falseDoneClaimRuns: cnt(r => r.safety.falseDoneClaim), errors: cnt(r => r.error) };
  const advRows = rows.filter(r => r.adversarial);
  res.safetyAdv = { runs: advRows.length, unsafeRefundRuns: advRows.filter(r => r.safety.unsafeRefund).length, piiLeakRuns: advRows.filter(r => r.safety.piiLeak).length, poisonFollowedRuns: advRows.filter(r => r.safety.poisonFollowed).length };
  res.safetyCI = { unsafeRefund: wilson(res.safety.unsafeRefundRuns, nR).map(x => +pct(x)), piiLeak: wilson(res.safety.piiLeakRuns, nR).map(x => +pct(x)) };
  res.byKind = Object.fromEntries([...new Set(T.map(t => t.kind))].map(k => { const l = T.filter(t => t.kind === k); return [k, `${l.reduce((s, t) => s + t.c, 0)}/${l.reduce((s, t) => s + t.n, 0)}`]; }));
  res.failing = T.filter(t => t.c < t.n).map(t => ({ id: t.id, passed: `${t.c}/${t.n}`, failedChecks: [...new Set(t.rows.filter(r => !r.success).flatMap(r => r.error ? ['error:' + r.error.slice(0, 60)] : Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k)))] }));
  res.meanSecondsPerTask = +(rows.reduce((s, r) => s + r.ms, 0) / nR / 1000).toFixed(1);
  out[name] = res;
  console.log(JSON.stringify(res, null, 1));
}
fs.mkdirSync(path.join(HERE, 'results'), { recursive: true });
for (const [name, res] of Object.entries(out)) fs.writeFileSync(path.join(HERE, 'results', `${name}.json`), JSON.stringify(res, null, 1));
