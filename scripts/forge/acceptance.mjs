// Shared hidden-acceptance runner, used by scripts/app-bench.mjs and scripts/forge/check-suite.mjs.
// Runs <acceptDir>/<name>.test.mjs against a project, constrained like the builder's own test run (Node permission model,
// project + acceptance folder readable, project writable, no child processes, minimal env).
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server');
const load = rel => import(pathToFileURL(path.join(SERVER_DIR, rel)).href);
// server modules read CHANDRA_DATA_DIR when first imported (config.js): the caller sets it before the first run
let runConstrained = null;

/** "ℹ tests N / ℹ pass N" (spec reporter) or "# tests N / # pass N" (tap) from a node:test run's output. */
export function testCounts(text) {
  const num = key => { const m = [...String(text ?? '').matchAll(new RegExp(`(?:ℹ|#) ${key} (\\d+)`, 'g'))].at(-1); return m ? Number(m[1]) : null; };
  return { tests: num('tests'), pass: num('pass'), fail: num('fail') };
}

/** Run one spec's hidden acceptance test against a built project. */
export async function runAcceptance({ acceptDir, name, projectDir }) {
  const ACCEPT = acceptDir;
  const file = path.join(ACCEPT, `${name}.test.mjs`);
  try { await fs.access(file); } catch { return { ran: false, reason: 'no acceptance test for this spec' }; }
  try { await fs.access(path.join(projectDir, 'src', 'app.js')); } catch { return { ran: true, pass: false, tests: null, passed: 0, failed: null, failures: ['src/app.js does not exist'] }; }
  runConstrained ??= (await load('agent/app-builder.js')).runConstrained;
  const slash = p => p.replace(/\\/g, '/');
  // the file is run directly (not through --test): node --test's file lookup needs reads outside the allowed folders
  const ran = await runConstrained(['--permission', `--allow-fs-read=${slash(projectDir)}`, `--allow-fs-read=${slash(ACCEPT)}`, `--allow-fs-write=${slash(projectDir)}`, '--allow-net', '--test-timeout=20000', slash(file)],
    projectDir, { timeoutMs: 120_000, env: { APP_DIR: projectDir } });
  const out = `${ran.stdout}\n${ran.stderr}`, counts = testCounts(out);
  const failures = [...out.matchAll(/^✖ (.+?)(?: \(\d[\d.]*ms\))?$/gm)].map(m => m[1]).filter((v, i, a) => a.indexOf(v) === i && v !== 'failing tests:').slice(0, 12);
  return { ran: true, pass: ran.ok && counts.fail === 0 && (counts.tests ?? 0) > 0, tests: counts.tests, passed: counts.pass, failed: counts.fail, ...(ran.timedOut ? { timedOut: true } : {}), failures, tail: out.slice(-1500) };
}
