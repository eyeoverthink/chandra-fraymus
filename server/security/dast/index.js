// Sandboxed dynamic verification (DAST): the approved action (2026-12-12, the owner: "Yes, add it").
//
// Static analysis cannot prove that an entry point refuses strangers; running the app and asking it can. Running a
// client's code is the owner's explicit choice EACH time: this runs only from POST /api/security/findings/dynamic, which
// needs a Bearer token with the admin scope (never a tokenless caller, not even the local page) and a reason, and
// leaves a signed admin_audit receipt naming the repo, the code hash, the image id and the fixture hash. Nothing here
// is called by a static scan: scan.js, analyze*.js and the scan worker never import this folder.
//
// Before anything runs: the reason is checked, the image must be an immutable sha256 id, the request must name the
// scan the person viewed (scan id and code hash; a newer scan is a 409), the dynamic section must be valid, Docker's
// hardening preflight must pass (a clear 503 when Docker is not running), and a fresh static scan's code hash must
// equal the scan's (the code on disk is the code that was reviewed; the static scan executes nothing).
import { scanInventory, publicEntryApprovals, reasonProblem, scanInWorker, MAX_NOTE } from '../findings.js';
import { canonicalPrincipal } from '../principal.js';
import { readDynamicConfig, dastImage } from './config.js';
import { buildPlan, analyseResponse, judge, verdictCounts, entryKey } from './plan.js';
import { probeScript, parseProbeOutput } from './probe-script.js';
import { createDastDockerRunner, DAST_LIMITS } from './docker-runner.js';
import { saveDynamicRun, getDynamicRun, normRoot } from './store.js';

const err = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
let running = false;

/** The default runner: the hardened Docker runner for the configured image (or null when no valid image is set). */
export function defaultDastRunner(env = process.env) {
  const img = dastImage(env);
  return img.ok ? createDastDockerRunner({ image: img.image }) : null;
}

/** The fresh code hash of a folder, by a static scan (which runs no target code) with the scan's own options. */
async function freshCodeHash(root, options) {
  const r = await scanInWorker(root, { exclude: Array.isArray(options?.exclude) ? options.exclude : [] });
  return r?.coverage?.codeHash ?? null;
}

/**
 * Run the dynamic probes for a scanned folder. `audit` (an object) is filled as soon as each fact is known, so the
 * route's receipt names what was attempted even when the run is refused. Returns the stored run.
 */
export async function runDynamic(root, { reason, scanId = null, codeHash = null } = {}, { by, via = null, runner = undefined, codeHashNow = freshCodeHash, env = process.env, now = Date.now, audit = {} } = {}) {
  audit.root = normRoot(root);
  const rp = reasonProblem(reason);
  if (rp) throw err(`running the app for dynamic probes ${rp}`);
  if (String(reason).length > MAX_NOTE) throw err(`the reason is too long (at most ${MAX_NOTE} characters)`);
  if (!by) throw err('who asked is required', 500);
  const img = dastImage(env);
  if (!img.ok) throw err(`nothing was run: ${img.why}`, 409);
  audit.imageDigest = img.image;
  const inv = scanInventory(root);
  if (!inv.scanId) throw err('this folder has no scan on record: scan it, review the inventory, then run the dynamic probes', 404);
  audit.scan = inv.scanId; audit.codeHash = inv.codeHash;
  if (!inv.codeHash || !Array.isArray(inv.inventory)) throw err('the last scan recorded no code hash or inventory (an older scan): rescan first', 409);
  if (String(scanId ?? '') !== inv.scanId || String(codeHash ?? '') !== inv.codeHash) {
    throw err(`the inventory changed since you viewed it: ${scanId ? `you viewed scan ${String(scanId).slice(0, 40)}` : 'the request named no scan id and code hash'}, the latest scan is ${inv.scanId} (code ${inv.codeHash.slice(0, 12)}). Reload, review, and ask again.`, 409);
  }
  const { config, fixtureHash } = readDynamicConfig(root);
  audit.fixtureHash = fixtureHash;
  const r = runner === undefined ? defaultDastRunner(env) : runner;
  if (!r) throw err('nothing was run: no sandbox runner is configured', 503);
  if (running) throw err('a dynamic run is already going: wait for it to finish', 409);
  running = true;
  const at = now();
  try {
    const h = await r.health();
    audit.dockerAvailable = !!h?.available;
    if (!h?.available) throw err(`Docker is not available, so nothing was run: ${h?.reason || 'the local Docker engine did not answer'}. Start Docker Desktop (or the local Docker engine) and ask again.`, 503);
    const fresh = await codeHashNow(root, inv.options);
    if (!fresh || fresh !== inv.codeHash) throw err(`the code on disk changed since scan ${inv.scanId} (code ${inv.codeHash.slice(0, 12)} then, ${String(fresh || 'unknown').slice(0, 12)} now): rescan, review, and ask again. Nothing was run.`, 409);
    // public by design: the scan's own 'public' state, or a declaration two different named admins approved
    const approvals = publicEntryApprovals(root);
    const publicKeys = new Set(inv.inventory.filter(e => e.declared && new Set((approvals.get(e.declared.id) || []).map(canonicalPrincipal)).size >= 2).map(entryKey));
    const plan = buildPlan(inv.inventory, config, { publicKeys, now: at });
    audit.probes = plan.probes.length;
    const script = probeScript({ port: config.port, readyPath: config.readyPath, readyMs: DAST_LIMITS.readyMs, probes: plan.probes });
    let out, failed = null;
    try { out = await r.run({ repoDir: root, argv: config.argv, port: config.port, env: config.env, script, plan }); }
    catch (e) { failed = e; }
    const base = { root, scanId: inv.scanId, codeHash: inv.codeHash, image: img.image, fixtureHash, by, via, reason: String(reason).trim(), at };
    if (failed) {
      const a = failed.dastAudit || {};
      const id = saveDynamicRun({ ...base, status: 'failed', termination: a.stage || null, engineId: a.engineId, treeHash: a.treeHash, ms: a.ms ?? (now() - at), cleanup: a.cleanup, copied: a.copied, error: failed.message, verdicts: judge(plan, {}, { runFailed: 'the sandbox run failed' }) });
      Object.assign(audit, { run: id, status: 'failed', cleanupConfirmed: a.cleanup?.confirmed ?? null, codeMayHaveRun: !!a.codeMayHaveRun, treeHash: a.treeHash ?? null });
      throw err(`the dynamic run failed and was cleaned up${a.cleanup && !a.cleanup.confirmed ? ' (cleanup NOT confirmed: the sandbox is disabled until an operator removes the leftovers and Chandra restarts)' : ''}: ${failed.message}`, failed.code === 'dast_unavailable' ? 503 : 502, { run: getDynamicRun(id) });
    }
    const parsed = parseProbeOutput(out.stdout);
    // bodies dropped here; the PHI check is the slow part, so the loop yields to the server every few answers
    const answers = {};
    let i = 0;
    for (const [k, v] of Object.entries(parsed.answers)) { answers[k] = analyseResponse(v); if (++i % 16 === 0) await new Promise(res => setImmediate(res)); }
    const runFailed = out.termination === 'app-exited' ? `the app exited (code ${out.exitCode ?? '?'}) before it could be probed`
      : !parsed.ready ? `the app did not answer on port ${config.port} within ${DAST_LIMITS.readyMs / 1000} s` : out.termination !== 'exit' ? `the run ended early (${out.termination})` : null;
    const verdicts = judge(plan, answers, { runFailed });
    const status = out.termination === 'app-exited' || !parsed.ready ? 'app-not-ready' : out.termination !== 'exit' || !parsed.done ? 'ended-early' : 'complete';
    const id = saveDynamicRun({ ...base, status, termination: out.termination, engineId: out.engineId, treeHash: out.treeHash, ms: out.ms ?? (now() - at), cleanup: out.cleanup, copied: out.copied, verdicts,
      error: out.cleanup && !out.cleanup.confirmed ? 'cleanup was not confirmed' : null });
    const { counts } = verdictCounts(verdicts);
    Object.assign(audit, { run: id, status, treeHash: out.treeHash ?? null, counts, cleanupConfirmed: out.cleanup?.confirmed ?? null, engineId: out.engineId ?? null });
    return getDynamicRun(id);
  } finally { running = false; }
}
