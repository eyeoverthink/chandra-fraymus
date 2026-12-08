#!/usr/bin/env node
// Seal the hidden suite: node scripts/forge/seal-suite.mjs --root <hidden> --out <chandra-models>/suite/seal.json
import fs from 'node:fs';
import path from 'node:path';
import { sealSuite, suiteShape } from '../../server/forge/seal.js';

const MIN_SPECS = 40;
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const die = (m) => { console.error(m); process.exit(1); };

const root = opt('--root'), out = opt('--out');
if (!root || !out) die('usage: seal-suite.mjs --root <hidden-suite> --out <seal.json> [--allow-small] [--dry-run]');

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
