/**
 * Support routes and fleet tools. The knowledge base and customer memory live in Chandra's database (their own tables).
 * Order actions exist only when a backend is configured: SUPPORT_BACKEND=mock gives an empty in-memory store for trying
 * the flow (a later live backend asks a person for every action unless SUPPORT_AUTO_REFUNDS=1). Without it no agent
 * can "refund" anything. Answers use the model pool at the interactive class.
 */
import { createKb } from './kb.js';
import { answerQuestion } from './answer.js';
import { detectLanguageWithModel } from './language.js';
import { createCustomerContext } from './customer-context.js';
import { createMockBackend, createSupportActions, createSupportTools } from './actions.js';
import { DEFAULT_POLICY } from './policy.js';
import { parseContacts } from './scan-words.js';
import { createSupportAgent } from './agent.js';
import { createDesk } from './desk.js';
import { messageReadProblem } from '../security/read-gate.js';
import { guardInbound, recordInboundGuard } from '../fleet/inbound.js';

/** Round 22 review: desk tickets hold customer messages (possible PHI), so reading them takes the stricter gate the security findings
 *  use (server/security/routes.js findingsReadProblem): a Bearer token of any scope, the local operator secret, or Chandra's own page
 *  credentials. A tokenless loopback caller is refused. null when allowed, else the reason. */
// (round 23: the one gate, server/security/read-gate.js, which the fleet's thread reads use too)
export const deskReadProblem = messageReadProblem;
const deskRead = (req, res, next) => { const why = deskReadProblem(req); if (why) return res.status(403).json({ error: `Support desk tickets need a Bearer token, the local operator secret, or Chandra's own page (${why}).` }); next(); };
const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
const int = (v, lo, hi, d) => Math.min(hi, Math.max(lo, parseInt(v, 10) || d));
const str = (v, max) => String(v ?? '').slice(0, max);

let svc = null;
const byDeps = new WeakMap();   // one service per deps object (a fresh one per request rebuilt the knowledge base every time)
/** The live support service (lazy). deps for tests: { db, chat, backend }. */
export async function getSupport(deps = {}) {
  if (svc && !deps.db) return svc;
  if (deps.db && byDeps.has(deps)) return byDeps.get(deps);
  const db = deps.db || (await import('../db.js')).db;
  const chat = deps.chat || (async (messages, opts = {}) => (await import('../commerce/shared.js')).chatOllama(messages, { ...opts, priority: opts.priority || 'interactive' }));
  // meaning-based search as the last resort: the local nomic-embed-text model (server/retrieval/embedding.js)
  const embedder = deps.embedder !== undefined ? deps.embedder : await (async () => { try { const { createEmbeddingProvider } = await import('../retrieval/embedding.js'); const { OLLAMA_URL } = await import('../config.js'); return createEmbeddingProvider({ url: OLLAMA_URL }); } catch (e) { console.error(`[support] no embedding search: ${e.message}`); return null; } })();
  // the owner's approved phone numbers, email addresses and links (comma-separated); any other contact in an article
  // quarantines it and any other contact in an answer escalates it (round 9)
  const kb = createKb({ db, embedder, allowedContacts: deps.allowedContacts || parseContacts(process.env.CHANDRA_SUPPORT_CONTACTS) });
  const context = createCustomerContext({ db });
  const backend = deps.backend || (process.env.SUPPORT_BACKEND === 'mock' ? createMockBackend({ orders: [] }) : null);
  const actions = backend ? createSupportActions({ db, backend }) : null;
  const answer = async (question, { customerId = null, lang = null } = {}) => {
    const l = lang || (await detectLanguageWithModel(question, { chat })).lang;
    const r = await answerQuestion({ question, kb, chat, lang: l });
    if (customerId) context.remember(customerId, { issue: question, outcome: r.status === 'answered' ? 'answered' : 'escalated', lang: l });
    return r;
  };
  // round 22 (ruling 1): the round-21 desk answers the verified customer channel; its held cards go to the fleet approval queue
  let desk = null;
  if (actions) {
    try {
      const fleet = deps.fleet || await import('../fleet/runtime.js');
      desk = createDesk({ db, agent: createSupportAgent({ kb, actions, context, chat }), fleet, userId: deps.deskUserId || 'local' });
    } catch (e) { console.error(`[support] desk unavailable: ${e.message}`); }
  }
  const s = { db, kb, context, backend, actions, answer, chat, desk };
  if (!deps.db) svc = s; else byDeps.set(deps, s);
  return s;
}

export async function createSupportFleetTools(deps = {}) {
  const s = await getSupport(deps);
  return createSupportTools({ kb: s.kb, answer: s.answer, actions: s.actions, backend: s.backend, includeActions: !!s.actions });
}

export function installSupportRoutes(app, deps = {}) {
  const get = () => getSupport(deps);
  app.get('/api/support', route(async (_req, res) => { const s = await get(); res.json({ kb: s.kb.stats(), backend: s.backend ? { name: s.backend.name, live: !!s.backend.live } : null, policy: DEFAULT_POLICY }); }));
  app.get('/api/support/policy', route(async (_req, res) => res.json(DEFAULT_POLICY)));
  app.get('/api/support/kb/docs', route(async (_req, res) => res.json({ docs: (await get()).kb.listDocs() })));
  app.get('/api/support/kb/search', route(async (req, res) => res.json({ passages: (await get()).kb.search(str(req.query.q, 500), { limit: int(req.query.limit, 1, 20, 4) }) })));
  app.post('/api/support/kb/docs', route(async (req, res) => { const b = req.body || {}; res.status(201).json((await get()).kb.upsertDoc({ id: str(b.id, 120), title: str(b.title, 300), text: str(b.text, 400_000), source: 'api' })); }));
  app.post('/api/support/kb/sync', route(async (req, res) => {
    const docs = Array.isArray(req.body?.docs) ? req.body.docs.slice(0, 500).map(d => ({ id: str(d?.id, 120), title: str(d?.title, 300), text: str(d?.text, 400_000), source: 'api' })) : null;
    if (!docs) return res.status(400).json({ error: 'send { docs: [{ id, title, text }] }' });
    res.json((await get()).kb.sync(docs));
  }));
  app.delete('/api/support/kb/docs/:id', route(async (req, res) => res.json({ removed: (await get()).kb.removeDoc(req.params.id) })));
  app.post('/api/support/answer', route(async (req, res) => {
    // round 30 (gap 1): the guard reads the whole question (up to 100,000 characters); the answerer gets the sealed text's first 2,000
    const q = str(req.body?.question, 100_000).trim();
    if (!q) return res.status(400).json({ error: 'send { question }' });
    // round 24 (ruling 1): the one inbound pipeline first. An emergency is answered with the emergency referral and nothing else runs
    // or is stored (the guard log keeps the sealed line); otherwise only the sealed text reaches the answerer and support_tickets.
    const s = await get();
    const g = await guardInbound({ text: q, origin: 'customer', db: s.db, clinicCountry: process.env.CHANDRA_CLINIC_COUNTRY || null });
    recordInboundGuard(s.db, { route: 'support.answer' }, g);
    if (g.emergency) return res.json({ status: 'emergency', emergency: true, reply: g.reply, lang: g.lang, citations: [] });
    // round 26 (ruling 4): the judge-down fail-safe, as on the desk, the fleet and MCP: the safety line, a person reads it, nothing
    // is answered or remembered this turn
    // round 30 (gap 2): and then the answer as usual (an answer moves no money), so the help desk keeps working while the judge is down
    const out = await s.answer(g.sealedText.slice(0, 2000), { customerId: req.body?.customerId ? str(req.body.customerId, 120) : null });
    if (g.failSafe) return res.json({ ...out, status: out?.status || 'needs_person', emergency: false, failSafe: true, flagged: true, reply: [g.reply, out?.reply].filter(Boolean).join('\n\n'), lang: out?.lang || g.lang, citations: out?.citations || [] });
    // round 26 (ruling 2): a judge "yes" with nothing to corroborate it: the check-in first, then the answer as usual (the guard log
    // row carries rule judge.check_in for a person to glance at)
    if (g.checkIn) return res.json({ ...out, reply: [g.reply, out?.reply].filter(Boolean).join('\n\n'), checkIn: true, flagged: true });
    res.json(out);
  }));
  // round 22 (ruling 1): the desk on a verified customer channel. Same /api auth as POST /api/fleet/runs (a write needs the `run`
  // scope; unauthenticated loopback only in dev): the authenticated channel names the customer it verified (`customer.id`), exactly
  // like the fleet's `subject`; the message text never names the customer. With no desk (no store backend), nothing is answered: 503.
  const desk = async () => { const s = await get(); if (!s.desk) throw Object.assign(new Error('the support desk is not available (no store backend is configured)'), { status: 503 }); return s.desk; };
  app.post('/api/support/desk/messages', route(async (req, res) => {
    const b = req.body || {};
    // round 23: the channel may also give the verified customer's country / phone / address (they only choose emergency numbers),
    // the files the customer sent (sealed and kept), and the origin ('relayed' for a phone relay: such a line never authorises money)
    const c = b.customer && typeof b.customer === 'object' ? b.customer : null;
    const customer = c ? { id: c.id, ...(typeof c.country === 'string' ? { country: str(c.country, 60) } : {}), ...(typeof c.phone === 'string' ? { phone: str(c.phone, 40) } : {}), ...(c.address != null ? { address: typeof c.address === 'string' ? str(c.address, 300) : c.address } : {}) } : null;
    res.json(await (await desk()).message({ customer, text: b.text, ticketId: b.ticketId ? str(b.ticketId, 40) : null,
      attachments: Array.isArray(b.attachments) ? b.attachments : [], images: Array.isArray(b.images) ? b.images : [], origin: b.origin === 'relayed' ? 'relayed' : 'customer' }));
  }));
  app.get('/api/support/desk/tickets/:id', deskRead, route(async (req, res) => {
    const t = (await desk()).ticket(str(req.params.id, 40), req.query.customerId != null ? str(req.query.customerId, 120) : null);
    if (!t) return res.status(404).json({ error: 'no such ticket' });
    res.json(t);
  }));
  app.get('/api/support/desk/handoffs', deskRead, route(async (req, res) => res.json({ tickets: (await desk()).handoffs({ limit: int(req.query.limit, 1, 500, 50) }) })));
  app.get('/api/support/actions', route(async (req, res) => { const s = await get(); res.json({ backend: s.backend?.name || null, actions: s.actions ? s.actions.list({ limit: int(req.query.limit, 1, 500, 50) }) : [] }); }));
  app.get('/api/support/actions/:id/verify', route(async (req, res) => { const s = await get(); if (!s.actions) return res.status(404).json({ error: 'no support backend configured' }); res.json(s.actions.verify(req.params.id)); }));
}
