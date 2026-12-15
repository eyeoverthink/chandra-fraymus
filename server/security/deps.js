// Offline dependency check: package-lock.json against the bundled advisory snapshot. No network.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
let snapshotCache = null;
export function loadAdvisories() {
  if (!snapshotCache) snapshotCache = JSON.parse(readFileSync(join(HERE, 'advisories.json'), 'utf8'));
  return snapshotCache;
}

/** Parse "1.2.3-beta.1" into [1,2,3,prerelease]. Returns null when it is not a plain semver. */
export function parseVersion(v) {
  const m = String(v || '').trim().replace(/^[v=]/, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || ''] : null;
}
export function compareVersions(a, b) {
  const x = parseVersion(a); const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  if (x[3] === y[3]) return 0;
  if (!x[3]) return 1; // a release is greater than its prerelease
  if (!y[3]) return -1;
  return x[3] < y[3] ? -1 : 1;
}
export function inRange(version, [from, to]) {
  return compareVersions(version, from) >= 0 && compareVersions(version, to) < 0;
}

/** Walk a lockfile (v1 `dependencies` or v2/v3 `packages`) into [{name, version, line}]. */
export function lockedPackages(lockText) {
  let lock;
  try { lock = JSON.parse(lockText); } catch { return null; }
  const out = [];
  const lines = lockText.split('\n');
  const lineOf = (needle) => { const i = lines.findIndex(l => l.includes(needle)); return i < 0 ? 1 : i + 1; };
  if (lock.packages && typeof lock.packages === 'object') {
    for (const [key, info] of Object.entries(lock.packages)) {
      if (!key || !info || !info.version) continue;
      const name = info.name || key.split('node_modules/').pop();
      out.push({ name, version: info.version, line: lineOf(`"${key}"`), dev: !!info.dev });
    }
  } else if (lock.dependencies) {
    const walk = (deps) => {
      for (const [name, info] of Object.entries(deps || {})) {
        if (info && info.version) out.push({ name, version: info.version, line: lineOf(`"${name}"`), dev: !!info.dev });
        if (info && info.dependencies) walk(info.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return out;
}

/** Scan root/package-lock.json. Returns { findings, skipped } and never throws. */
export function scanDependencies(root) {
  const lockPath = join(root, 'package-lock.json');
  if (!existsSync(lockPath)) return { findings: [], skipped: 'no package-lock.json at the scan root: dependency check skipped (yarn.lock and pnpm-lock.yaml are not read)' };
  let text;
  try { text = readFileSync(lockPath, 'utf8'); } catch (e) { return { findings: [], skipped: `package-lock.json unreadable: ${e.message}` }; }
  const pkgs = lockedPackages(text);
  if (!pkgs) return { findings: [], skipped: 'package-lock.json is not valid JSON: dependency check skipped' };
  const snap = loadAdvisories();
  const byName = new Map();
  for (const a of snap.advisories) { if (!byName.has(a.package)) byName.set(a.package, []); byName.get(a.package).push(a); }
  const findings = [];
  const seen = new Set();
  for (const p of pkgs) {
    for (const a of byName.get(p.name) || []) {
      if (!a.ranges.some(r => inRange(p.version, r))) continue;
      const k = `${p.name}@${p.version}:${a.id}`;
      if (seen.has(k)) continue; seen.add(k);
      findings.push({
        ruleId: 'deps/vulnerable-dependency', file: 'package-lock.json', line: p.line, col: 1, severity: a.severity,
        message: `${p.name}@${p.version}: ${a.id} ${a.title} (fixed in ${a.fixed}).${p.dev ? ' Dev dependency.' : ''}`,
        snippet: `${p.name}@${p.version}`, properties: { advisory: a.id, package: p.name, version: p.version, dev: p.dev },
      });
    }
  }
  return { findings, skipped: null, packages: pkgs.length, snapshot: snap.snapshot };
}
