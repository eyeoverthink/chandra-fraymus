// Model Forge: REST routes and the model_forge agent tool.
// POST /api/forge/receipts mints a signed forge receipt and is an admin write (ADMIN_API_ROUTES in server/mcp/auth.js);
// everything else here is a read.
import { FORGE_STEPS, FORGE_STATUSES, getModelEntity, listModelEntities, listRuns, timingSummary } from './store.js';
import { mintForgeReceipt } from './receipts.js';

const FORGE_VERIFY_SIGNED_MAX = 200;
import { getReceipt, verifyReceipt, verifyChain, listReceipts } from '../fleet/receipts.js';

const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => { if (e.status) res.status(e.status).json({ error: e.message }); else next(e); });
const fail = (status, message) => Object.assign(new Error(message), { status });
const SHA256 = /^[0-9a-f]{64}$/i;

/** Check one receipt id against the pinned key: { ok, outcome } or { ok:false, outcome:'missing' }. */
function checkReceipt(id) {
  const r = getReceipt(id);
  if (!r) return { ok: false, outcome: 'missing' };
  return verifyReceipt(r.receipt, r.deliverable);
}

/** Every string under a `receipt` or `receiptId` key, anywhere in a component's data. */
function receiptIdsIn(data, out = new Set()) {
  if (Array.isArray(data)) { for (const v of data) receiptIdsIn(v, out); return out; }
  if (data && typeof data === 'object') {
    for (const [k, v] of Object.entries(data)) {
      if ((k === 'receipt' || k === 'receiptId') && typeof v === 'string' && v) out.add(v);
      else receiptIdsIn(v, out);
    }
  }
  return out;
}

function entityWithReceipts(e) {
  const ids = new Set();
  for (const name of ['eval', 'adapter']) if (e.components[name]) receiptIdsIn(e.components[name].data, ids);
  return { ...e, receipts: [...ids].map(id => ({ id, check: checkReceipt(id) })) };
}

/** `deps.mint` is a test seam (defaults to mintForgeReceipt). */
export function installForgeRoutes(app, { mint = mintForgeReceipt } = {}) {
  app.post('/api/forge/receipts', route(async (req, res) => {
    const { step, subject, artifactSha256, timing, detail, entityId } = req.body || {};
    if (!FORGE_STEPS.includes(step)) throw fail(400, `step must be one of ${FORGE_STEPS.join(', ')}`);
    if (typeof subject !== 'string' || !subject.trim() || subject.length > 200) throw fail(400, 'subject must be a non-empty string (200 characters at most)');
    if (typeof artifactSha256 !== 'string' || !SHA256.test(artifactSha256)) throw fail(400, 'artifactSha256 must be 64 hex characters');
    if (!timing || typeof timing !== 'object' || Array.isArray(timing)) throw fail(400, 'timing must be an object { host, wallSeconds, hardware?, tokensIn?, tokensOut? }');
    if (detail != null && (typeof detail !== 'object' || Array.isArray(detail))) throw fail(400, 'detail must be an object');
    if (entityId != null && (typeof entityId !== 'string' || !getModelEntity(entityId))) throw fail(400, `no model entity ${String(entityId)}`);
    let out;
    try {
      out = mint({ step, subject: subject.trim(), artifactSha256: artifactSha256.toLowerCase(), timing,
        detail: { ...(detail || {}), ...(entityId ? { entityId } : {}) }, entityId: entityId || null });
    } catch (e) {
      // the input checks (normalizeTiming, hardware and detail caps) refuse before anything is written: 400; anything else is ours: 500
      if (e?.validation === true) throw fail(400, e.message);
      console.error('[forge] receipt mint failed:', e);
      throw fail(500, 'the forge receipt could not be minted (server error; see the server log)');
    }
    // a minted receipt is a success even when its forge_runs row failed: runRecordError says so
    res.status(201).json({ id: out.id, runId: out.runId, forgeRunId: out.forgeRunId ?? null, ...(out.runRecordError ? { runRecordError: out.runRecordError } : {}) });
  }));
  app.get('/api/forge/runs', route(async (req, res) => res.json({ runs: listRuns({
    step: req.query.step ? String(req.query.step) : undefined, host: req.query.host ? String(req.query.host) : undefined, limit: req.query.limit }) })));
  app.get('/api/forge/timing', route(async (_req, res) => res.json({ summary: timingSummary() })));
  app.get('/api/forge/entities', route(async (req, res) => res.json({ entities: listModelEntities({ status: req.query.status ? String(req.query.status) : undefined }) })));
  app.get('/api/forge/entities/:id', route(async (req, res) => {
    const e = getModelEntity(String(req.params.id));
    if (!e) throw fail(404, 'no such model entity');
    res.json(entityWithReceipts(e));
  }));
}

/**
 * Verify one receipt id, or (no id) the whole chain's links and hashes WITHOUT signatures plus the signatures of the newest
 * FORGE_VERIFY_SIGNED_MAX forge receipts. A full signature pass over the live chain is synchronous and slow, so it is not done here.
 */
function verifyForge(id) {
  if (id) {
    const r = getReceipt(id);
    if (!r) return { ok: false, id, error: 'no such receipt' };
    const check = verifyReceipt(r.receipt, r.deliverable);
    const chain = verifyChain({ signatures: false });
    const chainProblems = chain.problems.filter(p => p.startsWith(`${id} `));
    return { id, kind: r.kind, ok: check.ok === true && chainProblems.length === 0, check, chainProblems };
  }
  const chain = verifyChain({ signatures: false });
  const forge = listReceipts({ kind: 'forge', limit: FORGE_VERIFY_SIGNED_MAX });
  const failed = forge.filter(r => !checkReceipt(r.id).ok).map(r => r.id);
  return { ok: chain.ok && failed.length === 0, checked: forge.length, failed, problems: chain.problems,
    scope: `chain links and hashes checked for all ${chain.length} receipts without signatures; signatures checked on the newest ${forge.length} forge receipts (at most ${FORGE_VERIFY_SIGNED_MAX})` };
}

export function createForgeTools() {
  return [{
    name: 'model_forge', group: 'skill', risk: 'safe',
    description: "Model Forge: Chandra's own models. action 'status' lists model entities by status (candidate, adopted, retired) and the newest 5 forge runs; 'timing' gives the mean wall time and tokens per second for each step on each host; 'verify' checks one forge receipt id, or with no id the receipt chain's links and hashes (no signatures) plus the signatures of the newest 200 forge receipts.",
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['status', 'timing', 'verify'], description: 'status, timing or verify' },
      id: { type: 'string', maxLength: 120, description: 'verify only: a receipt id (rc-…); leave out to check the chain and the newest 200 forge receipts' },
    }, required: ['action'], additionalProperties: false },
    execute: async ({ args = {} } = {}) => {
      if (args.action === 'status') {
        const entities = Object.fromEntries(FORGE_STATUSES.map(s => [s, listModelEntities({ status: s }).map(e => ({ id: e.id, name: e.name, components: Object.keys(e.components) }))]));
        return { entities, newestRuns: listRuns({ limit: 5 }) };
      }
      if (args.action === 'timing') return { summary: timingSummary() };
      if (args.action === 'verify') return verifyForge(args.id ? String(args.id) : null);
      return { error: "action must be 'status', 'timing' or 'verify'" };
    },
  }];
}
