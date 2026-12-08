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
const onlyGiven = process.argv.includes('--only');
const onlyNames = onlyGiven ? String(arg('only', '') ?? '').split(',').map(x => x.trim()).filter(Boolean) : [];
if (onlyGiven && !onlyNames.length) { console.error('--only needs a non-empty comma list of spec names'); process.exit(2); }
const ONLY = onlyGiven ? new Set(onlyNames) : null;
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const WORK = path.resolve(arg('work', `F:/Claude-Work/model-forge/check-suite-work/${STAMP}`));

// static imports above must stay free of server/db.js (they only pull node built-ins); server modules may open <CHANDRA_DATA_DIR>/chandra.db on import: always a scratch folder under --work, never a caller's env or the repo's data/
process.env.CHANDRA_DATA_DIR = path.join(WORK, '_data');

const shape = suiteShape(ROOT);
if (shape.problems.length) {
  console.error(`suite shape problems (${shape.problems.length}):`);
  for (const p of shape.problems) console.error(`  ${p}`);
  process.exit(2);
}

const unknown = ONLY ? [...ONLY].filter(n => !shape.names.includes(n)) : [];
const names = shape.names.filter(n => !ONLY || ONLY.has(n));
if (unknown.length || !names.length) { console.error(unknown.length ? `--only names not in the suite: ${unknown.join(', ')}` : 'no specs to check'); process.exit(2); }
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
