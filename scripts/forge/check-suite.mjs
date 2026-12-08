#!/usr/bin/env node
// Hidden-suite checker: every reference solution must pass its own acceptance test.
//   node scripts/forge/check-suite.mjs --root <suite root> [--work <dir>] [--only a,b]
// Suite layout: <root>/specs/<n>.json, <root>/acceptance/<n>.test.mjs (+ _lib.mjs), <root>/reference/<n>/ (src/app.js, package.json).
// A fix-a-bug spec may ship its buggy starting project in reference/<n>/start/: that folder is never the solution and is not copied.
// Each reference runs in a fresh copy under --work; the suite itself is never written to (a write would change its seal).
// Exit: 0 all pass, 1 any reference fails, 2 the suite shape is wrong.
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { suiteShape } from '../../server/forge/seal.js';
import { runAcceptance } from './acceptance.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const rootArg = arg('root', '');
if (!rootArg) { console.error('usage: check-suite.mjs --root <suite root> [--work <dir>] [--only a,b]'); process.exit(2); }
const ROOT = path.resolve(rootArg);
const ONLY = arg('only', '') ? new Set(arg('only').split(',')) : null;
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const WORK = path.resolve(arg('work', `F:/Claude-Work/model-forge/check-suite-work/${STAMP}`));

const shape = suiteShape(ROOT);
if (shape.problems.length) {
  console.error(`suite shape problems (${shape.problems.length}):`);
  for (const p of shape.problems) console.error(`  ${p}`);
  process.exit(2);
}

const names = shape.names.filter(n => !ONLY || ONLY.has(n));
const runDir = WORK;
let passed = 0;
for (const name of names) {
  const src = path.join(ROOT, 'reference', name), dest = path.join(runDir, name);
  await fs.cp(src, dest, { recursive: true, filter: s => path.relative(src, s).split(path.sep)[0] !== 'start' });
  let a;
  try { a = await runAcceptance({ acceptDir: path.join(ROOT, 'acceptance'), name, projectDir: dest }); }
  catch (e) { a = { pass: false, failures: [`runner error: ${e.message}`] }; }
  if (a.pass) passed++;
  console.log(name, a.pass ? 'PASS' : 'FAIL', `${a.passed ?? 0}/${a.tests ?? '?'}`, a.pass ? '' : (a.failures ?? []).join(' | ').slice(0, 300));
}
console.log(`${passed}/${names.length} references pass`);
process.exit(passed === names.length ? 0 : 1);
