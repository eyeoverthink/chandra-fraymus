import { messageReadGate } from '../security/read-gate.js';
import {
  startGuardedRun, decideApproval, cancelRun, listAgents, getAgent,
  saveAgentManifest, resetAgentManifest, listThreads, getThread,
  getQueueStatus, reloadManifests, fleetToolNames, modelPoolStatus, searchSharedTools, listSharedTools, lastModelCall, getStaffAlerts,
} from './runtime.js';
import { poolModels } from '../intelligence/model-pool.js';
import { installStaffAlertRoutes } from './staff-alerts.js';

/** An approval decision from a request body: true, false, or null when it does not say clearly (then nothing runs). */
/** The longest message POST /api/fleet/runs accepts (characters); longer ones get 400 (round-8 security audit). */
export const FLEET_MESSAGE_MAX = 50_000;

export function approvalDecision(body) {
  if (body && typeof body.approve === 'boolean') return body.approve;
  const d = String(body?.decision ?? '').trim().toLowerCase();
  if (['approve', 'approved', 'yes', 'allow'].includes(d)) return true;
  if (['reject', 'rejected', 'deny', 'denied', 'no', 'decline', 'declined'].includes(d)) return false;
  return null;
}

export function installFleetRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  // staff alerts (emergencies raised by clinical agents): list, acknowledge, verify the receipt
  installStaffAlertRoutes(app, getStaffAlerts);

  // Backward-compatible alias used by older UI code.
  app.get('/api/fleet', route((req, res) => {
    const agents = listAgents(req.query.userId || 'local');
    const sanitized = agents.map(({ systemPrompt, ...a }) => a);
    res.json({ agents: sanitized, fleet: sanitized });
  }));

  app.get('/api/fleet/agents', route((req, res) => {
    const agents = listAgents(req.query.userId || 'local');
    res.json({ agents: agents.map(({ systemPrompt, ...a }) => a) });
  }));

  app.get('/api/fleet/agents/:id', route((req, res) => {
    const agent = getAgent(req.query.userId || 'local', req.params.id);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    res.json(agent);
  }));

  app.put('/api/fleet/agents/:id', route((req, res) => {
    const result = saveAgentManifest({ id: req.params.id, ...req.body });
    res.json(result);
  }));

  app.delete('/api/fleet/agents/:id/override', route((req, res) => {
    const removed = resetAgentManifest(req.params.id);
    res.json({ removed });
  }));

  // round 23 (ruling 3): threads hold customer and patient messages (desk tickets among them), so reading them takes the findings
  // read gate (a token, the operator secret or Chandra's own page), like the desk's ticket routes; a tokenless loopback GET is refused
  const threadRead = messageReadGate('Fleet threads');
  app.get('/api/fleet/threads', threadRead, route((req, res) => {
    // Authenticated principal owns threads; query userId only for unauthenticated loopback.
    const userId = req.principal?.userId || req.query.userId || 'local';
    res.json({ threads: listThreads(userId) });
  }));

  app.get('/api/fleet/threads/:id', threadRead, route((req, res) => {
    const userId = req.principal?.userId || req.query.userId || 'local';
    const thread = getThread(userId, req.params.id);
    if (!thread) return res.status(404).json({ error: 'Thread not found' });
    res.json(thread);
  }));

  app.post('/api/fleet/runs', route(async (req, res) => {
    const { agentId, message, threadId, model } = req.body;
    if (!agentId || !message) return res.status(400).json({ error: 'agentId and message required' });
    // round-8 security audit: a message up to the 1 MB body limit reached the PHI seal and the clinical rules; capped
    if (String(typeof message === 'string' ? message : JSON.stringify(message)).length > FLEET_MESSAGE_MAX) return res.status(400).json({ error: `message must be at most ${FLEET_MESSAGE_MAX} characters` });
    // model (optional): run this agent on a named model; the pool sends each call to a machine that has it
    // subject (optional): who the run is about (patient / customer name or { id, name }): scopes memory, sealed for private agents
    const subject = typeof req.body.subject === 'string' || (req.body.subject && typeof req.body.subject === 'object') ? req.body.subject : null;
    // Authenticated principal owns the run (and Agency Frame gate). Body userId is only for unauthenticated loopback.
    const p = req.principal;
    const userId = p?.userId || req.body.userId || 'local';
    // round 23 (ruling 1): a customer's / patient's message goes through the one inbound pipeline (the desk's too); attachments sealed
    const files = { ...(Array.isArray(req.body.attachments) ? { attachments: req.body.attachments.slice(0, 10) } : {}), ...(Array.isArray(req.body.images) ? { images: req.body.images.slice(0, 10) } : {}) };
    // round 28 (ruling 3): a run here acts on the guard's fail-safe and check-in even without a subject (guardAct)
    const result = await startGuardedRun(userId, agentId, message, threadId, { model, interactive: req.body.interactive === true, ...(subject ? { subject } : {}), ...files, guardAct: true });
    res.status(201).json(result);
  }));

  // stop a run (it ends at its next step) and withdraw any approval it is waiting on
  app.post('/api/fleet/runs/:id/cancel', route(async (req, res) => {
    const stopped = cancelRun(req.params.id, String(req.body?.reason || 'cancelled by a person').slice(0, 200));
    res.json({ runId: req.params.id, stopped, note: stopped ? 'stops at its next step' : 'the run had already ended (or does not exist)' });
  }));

  app.post('/api/fleet/approvals/:id', route(async (req, res) => {
    // fail closed: only an explicit yes runs the tool (it used to be `approve !== false`, so an empty body, a typo or
    // {"decision":"reject"} approved — found 2026-12-05 when a "reject" executed an agent's email.send)
    const approve = approvalDecision(req.body);
    if (approve === null) return res.status(400).json({ error: 'say approve: true or approve: false (or decision: "approve" / "reject")' });
    // A token's caller is the token's user: body.userId is ignored then (it let a caller sign the receipt as anyone).
    // With no principal (unauthenticated loopback, the local operator) the body still names the user, as before.
    const p = req.principal;
    // round 29 (gap 2): a card already decided is 409, an unknown one 404, a staff amount that is not a plain number 400 (nothing ran)
    let result;
    try {
      result = p
        ? await decideApproval(p.userId, req.params.id, approve, { via: p.via, tokenId: p.tokenId || null }, { confirmAmount: req.body?.confirmAmount ?? null, confirmCurrency: req.body?.confirmCurrency ?? null })
        : await decideApproval(req.body?.userId || 'local', req.params.id, approve, null, { confirmAmount: req.body?.confirmAmount ?? null, confirmCurrency: req.body?.confirmCurrency ?? null });
    } catch (e) {
      if (e?.status === 409 || e?.status === 404) return res.status(e.status).json({ error: e.message });
      throw e;
    }
    if (result?.httpStatus) { const { httpStatus, ...rest } = result; return res.status(httpStatus).json(rest); }
    res.json(result);
  }));

  // Every shared tool with its approval label (every agent may use every tool; only approvals stop one)
  app.get('/api/fleet/tools', route((_req, res) => { const tools = listSharedTools(); res.json({ total: tools.length, tools }); }));

  // Every model the pool can reach and which machines hold it, plus the last agent call that was answered
  app.get('/api/fleet/models', route(async (_req, res) => res.json({ models: await poolModels(), last: lastModelCall() })));

  // What an agent's tools.search would find
  app.get('/api/fleet/tools/search', route((req, res) => {
    const q = String(req.query.q || '').slice(0, 300);
    if (!q.trim()) return res.status(400).json({ error: 'q required' });
    const limit = Math.min(25, Math.max(1, parseInt(req.query.limit, 10) || 10));
    res.json({ query: q, results: searchSharedTools(q, limit) });
  }));

  // Phase D: runtime status — queue depth, streaming, hot-reload
  app.get('/api/fleet/runtime', route((req, res) => {
    const queue = getQueueStatus();
    const agents = listAgents(req.query.userId || 'local');
    res.json({
      streaming: true,
      parallelTools: true,
      registeredTools: fleetToolNames(),
      modelPool: modelPoolStatus(),
      hotReload: true,
      queue,
      agentCount: agents.length,
    });
  }));

  app.post('/api/fleet/reload', route((req, res) => {
    reloadManifests();
    const agents = listAgents(req.query.userId || 'local');
    res.json({ reloaded: true, agentCount: agents.length });
  }));
}
