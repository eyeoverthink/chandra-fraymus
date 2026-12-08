#!/usr/bin/env node
// Seal the hidden suite: node scripts/forge/seal-suite.mjs --root <hidden> --out <chandra-models>/suite/seal.json
import fs from 'node:fs';
import path from 'node:path';
import { sealSuite, suiteShape } from '../../server/forge/seal.js';

const MIN_SPECS = 40;
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const die = (m) => { console.error(m); process.exit(1); };
const USAGE = 'usage: seal-suite.mjs --root <hidden-suite> --out <seal.json> [--allow-small] [--dry-run]';
// a value flag needs a value, and a value never starts with '--' (so "--root --out x" is refused, not read as root "--out")
const opt = (n) => {
  const i = args.indexOf(n);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v === '' || v.startsWith('--')) die(`${n} needs a value\n${USAGE}`);
  return v;
};

const root = opt('--root'), out = opt('--out');
if (!root || !out) die(USAGE);
let rootStat = null;
try { rootStat = fs.statSync(root); } catch { /* reported below */ }
if (!rootStat) die(`--root ${root} does not exist`);
if (!rootStat.isDirectory()) die(`--root ${root} is not a folder`);
// seal.json inside the suite would be sealed into the next seal, and would show as an added file on every check
const norm = p => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
const rel = path.relative(norm(root), norm(out));
const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
if (!outside) die(`--out ${out} is inside --root ${root}: write the seal outside the suite`);

const shape = suiteShape(root);
if (shape.problems.length) die(`suite shape problems:\n  ${shape.problems.join('\n  ')}`);
if (shape.names.length < MIN_SPECS && !flag('--allow-small')) {
  die(`suite has ${shape.names.length} specs; at least ${MIN_SPECS} required (--allow-small is for tests only)`);
}

const t0 = Date.now();
const sealed = sealSuite(root);
const seal = {
  format: 'forge-seal/1',
  root: sealed.root,
  count: sealed.count,
  leaves: sealed.leaves.map(({ path: p, sha256 }) => ({ path: p, sha256 })),
  sealedAt: new Date().toISOString(),
};
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(seal, null, 2));
console.log(`sealed ${sealed.leaves.length} files, root ${sealed.root} -> ${out}`);

if (flag('--dry-run')) { console.log('dry run: receipt not posted'); process.exit(0); }

const { postForgeReceipt, fetchReceipt } = await import('./forge-client.mjs');
const { id } = await postForgeReceipt({
  step: 'seal',
  subject: 'hidden-suite',
  artifactSha256: sealed.root,
  timing: { host: 'this-pc', hardware: 'cpu', wallSeconds: (Date.now() - t0) / 1000, tokensIn: 0, tokensOut: 0 },
  detail: { specs: shape.names.length, count: sealed.count },
});
const exported = await fetchReceipt(id);
const receiptPath = path.join(path.dirname(out), `${id}.json`);
fs.writeFileSync(receiptPath, JSON.stringify(exported, null, 2));
console.log(`receipt ${id} -> ${receiptPath}`);
