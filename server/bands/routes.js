/**
 * Bands — REST routes (2026-12-06). People form bands from a template, hand a band a piece of work (a handed-in gig
 * plays next, before the manager's own choices), break a band up, read records and chemistry, and accept templates
 * agents proposed. Literal paths (templates, instruments, chemistry, gigs) are registered before `/:id`.
 */
import { db } from '../db.js';
import { listTemplates, getTemplate, proposeTemplate, acceptTemplate, listInstruments, createBand, getBand, listBands,
  listGigs, getGig, createGig, breakUp, topChemistry } from './store.js';
import { pickMembers, MAX_BANDS_PER_AGENT } from './recruit.js';
import { bandsOfAgent } from './store.js';

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

async function defaultDeps() {
  const { listAgents } = await import('../fleet/runtime.js');
  const { managerTick } = await import('./manager.js');
  return { agents: () => listAgents('local'), kick: () => setImmediate(() => managerTick().catch(e => console.error('[bands] kick:', e.message))) };
}
const isRetired = id => { try { return !!db.prepare('SELECT 1 FROM agent_retirements WHERE agent_id = ? AND restored_at IS NULL').get(id); } catch { return false; } };

/** Form a band from a template: every instrument filled by the best free agent, or refused naming what is missing. */
export async function formBand({ template, name, formedBy, deps, exclude = [], require = [] }) {
  const tpl = getTemplate(template);
  if (!tpl || tpl.status !== 'active') throw bad(`no active template: ${template}`);
  const agents = typeof deps.agents === 'function' ? deps.agents() : deps.agents;
  // an agent forming a band plays in it: give it the instrument it fits best first
  const fixed = [];
  for (const a of require) {
    const me = agents.find(x => x.id === a);
    if (!me) continue;
    const r = await pickMembers({ ...tpl, instruments: tpl.instruments }, { agents: [me], score: deps.score, retired: isRetired, full: id => bandsOfAgent(id) >= MAX_BANDS_PER_AGENT });
    if (r.members[0]) fixed.push({ agentId: me.id, instrument: r.members[0].instrument });
  }
  const have = new Set(fixed.map(m => m.instrument));
  const rest = await pickMembers({ ...tpl, instruments: tpl.instruments.filter(i => !have.has(i)) }, {
    agents, score: deps.score, retired: isRetired, exclude: [...exclude, ...fixed.map(m => m.agentId)], full: id => bandsOfAgent(id) >= MAX_BANDS_PER_AGENT });
  if (rest.missing.length) throw bad(`nobody free plays ${rest.missing.join(', ')}`, 409);
  return createBand({ name: name || tpl.name, templateId: tpl.id, formedBy, members: [...fixed, ...rest.members] });
}

/** Queue a gig for a band; a handed-in gig plays next. objective, or a goal id from the queue. */
export function queueGig(bandId, { objective, goalId, handedBy }) {
  const band = getBand(bandId);
  if (!band) throw bad('no such band', 404);
  if (!['ready', 'resting'].includes(band.status)) throw bad(`the band is ${band.status}`, 409);
  if (goalId) {
    let g = null;
    try { g = db.prepare(`SELECT id, objective, status FROM goal_proposals WHERE id = ?`).get(goalId); } catch { /* no goals table */ }
    if (!g) throw bad('no such goal', 404);
    if (!['proposed', 'failed'].includes(g.status)) throw bad(`the goal is ${g.status}`, 409);
    return createGig({ bandId, workKind: 'goal', workId: g.id, objective: g.objective, handedBy });
  }
  const text = String(objective || '').trim();
  if (text.length < 8) throw bad('say what the band should do (objective) or name a goal (goalId)');
  return createGig({ bandId, workKind: 'request', objective: text.slice(0, 2000), handedBy });
}

export function installBandRoutes(app, injected = {}) {
  let depsP = null;
  const deps = async () => ({ ...(injected.agents && injected.kick ? {} : await (depsP ||= defaultDeps())), ...injected });
  const wrap = fn => async (req, res, next) => { try { await fn(req, res); } catch (e) { e.status ? res.status(e.status).json({ error: e.message }) : next(e); } };

  app.get('/api/bands/templates', wrap((req, res) => res.json({ templates: listTemplates({ status: req.query.status === 'all' ? null : (req.query.status || 'active') }) })));
  app.post('/api/bands/templates', wrap((req, res) => res.status(201).json({ template: proposeTemplate({ ...req.body, proposedBy: 'person' }) })));
  app.post('/api/bands/templates/:id/accept', wrap((req, res) => {
    if (!getTemplate(req.params.id)) throw bad('no such template', 404);
    res.json({ template: acceptTemplate(req.params.id) });
  }));
  app.get('/api/bands/instruments', wrap((req, res) => res.json({ instruments: listInstruments() })));
  app.get('/api/bands/chemistry', wrap((req, res) => res.json({ pairs: topChemistry({ limit: Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20)) }) })));
  app.get('/api/bands/gigs/:gigId', wrap((req, res) => {
    const gig = getGig(req.params.gigId);
    if (!gig) throw bad('no such gig', 404);
    res.json({ gig, turns: db.prepare(`SELECT * FROM band_turns WHERE gig_id = ? ORDER BY round, position`).all(gig.id) });
  }));
  app.get('/api/bands', wrap(async (req, res) => {
    const { bandManagerStatus } = await import('./manager.js');
    res.json({ bands: listBands({ status: req.query.status || null }), manager: bandManagerStatus() });
  }));
  app.post('/api/bands', wrap(async (req, res) => {
    if (req.body?.work != null && String(req.body.work).trim().length < 8) throw bad('say what the band should do first in at least a few words, or leave work out');
    const band = await formBand({ template: req.body?.template, name: req.body?.name, formedBy: 'person', deps: await deps() });
    let gig = null;
    if (req.body?.work) { gig = queueGig(band.id, { objective: req.body.work, handedBy: 'person' }); (await deps()).kick(); }
    res.status(201).json({ band, gig });
  }));
  app.get('/api/bands/:id', wrap((req, res) => {
    const band = getBand(req.params.id);
    if (!band) throw bad('no such band', 404);
    res.json({ band });
  }));
  app.get('/api/bands/:id/gigs', wrap((req, res) => res.json({ gigs: listGigs(req.params.id, { limit: Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20)) }) })));
  app.post('/api/bands/:id/play', wrap(async (req, res) => {
    const gig = queueGig(req.params.id, { objective: req.body?.objective, goalId: req.body?.goalId, handedBy: 'person' });
    (await deps()).kick();
    res.status(202).json({ gig });
  }));
  app.post('/api/bands/:id/break-up', wrap((req, res) => {
    if (!getBand(req.params.id)) throw bad('no such band', 404);
    breakUp(req.params.id, `broken up by a person: ${String(req.body?.reason || 'no reason given').slice(0, 200)}`);
    res.json({ band: getBand(req.params.id) });
  }));
}
