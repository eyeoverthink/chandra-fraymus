// The Cast: REST routes and agent tools. Route order matters: fixed paths before /api/cast/:id.
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { DATA_DIR } from '../config.js';
import { listEntities, getEntity, entityLog, exportEntity, importEntity, createEntity, setComponent, setStatus, logEntity } from './store.js';
import { db } from '../db.js';
import { personaToCast, validatePersona, modelfileFor, ARCHETYPES, EXAMPLE_PERSONAS, CANON_PERSONAS } from './persona.js';
import { menderProfile } from './mender.js';
import { ensureCastSeries } from '../media/series.js';
import { startNaming, namingJob, approveIdentities, leaveOut, withProblems } from './service.js';
import { duplicateGroups, applyMerge, undoMerge } from './merge.js';
import { designCandidates, chooseVoice } from './voice.js';
import { restartBuild, castBuilderInfo, latestBuildOutcome } from './build.js';
import { placeCharacter } from '../media/figures.js';
import { COLAB_DIR, exportBatch, importBatch, listBatches, waitingForLikeness } from './colab.js';
import { runAgentAndWait, cancelRun, listAgents } from '../fleet/runtime.js';

const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => { if (e.status) res.status(e.status).json({ error: e.message }); else next(e); });
const fail = (status, message) => Object.assign(new Error(message), { status });

// Voice candidates carry an absolute file path on disk; the client plays them through the audio route instead.
function withoutFilePaths(e) {
  const v = e?.components?.voice;
  if (!v || !Array.isArray(v.candidates)) return e;
  return { ...e, components: { ...e.components, voice: { ...v, candidates: v.candidates.map(({ file, ...c }) => c) } } }; // eslint-disable-line no-unused-vars
}

export function installCastRoutes(app, deps = {}) {
  const naming = deps.startNaming || startNaming;
  const withBuild = e => ({ ...e, lastBuild: ['named', 'building'].includes(e.status) ? latestBuildOutcome(e.id) : null });
  app.get('/api/cast', route(async (req, res) => res.json({ entities: listEntities({ status: req.query.status ? String(req.query.status) : undefined, kind: req.query.kind ? String(req.query.kind) : undefined }).map(withProblems).map(withoutFilePaths).map(withBuild) })));
  app.get('/api/cast/merges', route(async (_req, res) => res.json({ groups: await duplicateGroups(deps.embed ? { embed: deps.embed, agents: deps.agents } : {}) })));
  app.get('/api/cast/builder', route(async (_req, res) => res.json(await (deps.builderInfo || castBuilderInfo)())));
  // likeness training in Colab batches (server/cast/colab.js)
  app.get('/api/cast/colab', route(async (_req, res) => res.json({ on: process.env.CAST_LIKENESS === 'colab', folder: COLAB_DIR,
    waiting: waitingForLikeness().map(p => ({ id: p.id, name: p.name })), batches: listBatches() })));
  app.post('/api/cast/colab/export', route(async (req, res) => res.json(await exportBatch({ max: req.body?.max }))));
  app.post('/api/cast/colab/import', route(async (req, res) => {
    // only a batch folder inside the Colab folder: no other path on this machine is read
    const name = String(req.body?.batch || '');
    if (!/^cast-lora-[\w-]{1,60}$/.test(name)) throw fail(400, 'give batch: the name of a results folder in the Colab folder');
    const dir = join(COLAB_DIR, name, 'results');
    if (!existsSync(dir)) throw fail(404, `no ${name}/results folder in ${COLAB_DIR}: unzip the downloaded results there`);
    importBatch(dir).then(r => console.log(`[cast-colab] ${name}: ${r.imported.length} imported, ${r.refused.length} refused`), e => console.error(`[cast-colab] import ${name}: ${e.message}`));
    res.status(202).json({ started: true, batch: name, from: dir });
  }));
  app.post('/api/cast/merges/apply', route(async (req, res) => {
    const groups = req.body?.groups;
    if (!Array.isArray(groups) || !groups.length) throw fail(400, 'groups must be a non-empty list');
    const agents = deps.agents || listAgents();
    const known = new Set(agents.map(a => a.id));
    // every group is checked before any is applied
    for (const g of groups) {
      if (!g || typeof g.keep !== 'string' || !g.keep) throw fail(400, 'each group needs a keep agent id');
      if (!Array.isArray(g.merge) || !g.merge.length) throw fail(400, `the group keeping ${g.keep} has no agents to merge`);
      if (g.merge.some(id => typeof id !== 'string' || !id)) throw fail(400, 'merge must be a list of agent ids');
      if (g.merge.includes(g.keep)) throw fail(400, `${g.keep} cannot be both kept and merged`);
      if (new Set(g.merge).size !== g.merge.length) throw fail(400, `the group keeping ${g.keep} names an agent twice`);
      const unknown = [g.keep, ...g.merge].filter(id => !known.has(id));
      if (unknown.length) throw fail(400, `no such agent: ${unknown.join(', ')}`);
    }
    const allowHandWritten = req.body?.allowHandWritten === true;
    const results = [];
    for (const g of groups) results.push(applyMerge({ keep: g.keep, merge: g.merge, similarity: Number(g.similarity) || null }, agents, { allowHandWritten }));
    res.json({ applied: results });
  }));
  app.post('/api/cast/naming', route(async (req, res) => {
    const r = naming({ chat: deps.chat, isRealPerson: deps.isRealPerson, agents: deps.agents, redraft: req.body?.redraft === true });
    res.status(202).json({ jobId: r.jobId, already: !!r.already });
  }));
  app.get('/api/cast/naming/:jobId', route(async (req, res) => {
    const j = namingJob(String(req.params.jobId));
    if (!j) throw fail(404, 'no such job');
    res.json(j);
  }));
  app.get('/api/cast/persona/examples', route(async (_req, res) => res.json({ archetypes: ARCHETYPES, examples: EXAMPLE_PERSONAS, canon: CANON_PERSONAS })));
  // Persona Forge: a persona becomes a named person, ready for the builder (server/cast/persona.js). Admin (auth.js).
  app.post('/api/cast/persona', route(async (req, res) => {
    const persona = req.body;
    const bad = validatePersona(persona);
    if (bad) throw fail(400, bad);
    const { name, components } = personaToCast(persona);
    const norm = x => String(x ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const taken = listEntities().find(e => !['left_out', 'merged'].includes(e.status) && (norm(e.name) === norm(name) || norm(e.components?.identity?.name) === norm(name)));
    // replace: true updates a persona that has not been built yet (named, or building with no look sheet drawn), so a
    // look or a voice brief can be added without a new person; anything further along stays a 409
    // the nine canon personas are protected: replacing one needs canonOverride: true (this route is admin-only, auth.js)
    if (taken && req.body?.replace === true && taken.components?.identity?.canon === true && req.body?.canonOverride !== true) {
      throw fail(403, `${taken.name} is a canon persona and is protected: send canonOverride: true to replace it`);
    }
    if (taken && req.body?.replace === true && (taken.status === 'named' || (taken.status === 'building' && !taken.components?.look?.views))) {
      db.transaction(() => {
        for (const [comp, data] of Object.entries(components)) setComponent(taken.id, comp, data);
        setStatus(taken.id, 'named');
        logEntity(taken.id, { component: 'identity', action: 'persona_updated', detail: { fields: Object.keys(components) } });
      })();
      return res.json(withoutFilePaths(getEntity(taken.id)));
    }
    if (taken) throw fail(409, `the name "${name}" is already in the Cast (${taken.id})`);
    const id = db.transaction(() => {
      const { id: newId } = createEntity({ kind: 'person', name });
      for (const [comp, data] of Object.entries(components)) setComponent(newId, comp, data);
      setStatus(newId, 'named');
      logEntity(newId, { component: 'identity', action: 'persona_created', detail: { archetype: persona.archetype || null } });
      return newId;
    })();
    res.json(withoutFilePaths(getEntity(id)));
  }));
  app.get('/api/cast/:id/modelfile', route(async (req, res) => {
    const e = getEntity(String(req.params.id));
    if (!e) throw fail(404, 'no such entity');
    const slug = String(e.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'person';
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="Modelfile-${slug}"`);
    res.send(modelfileFor(e));
  }));
  // the Mender record for a person, with real SHA-256 hashes of their real files (server/cast/mender.js)
  app.get('/api/cast/:id/mender-profile', route(async (req, res) => {
    const e = getEntity(String(req.params.id));
    if (!e) throw fail(404, 'no such entity');
    res.json(menderProfile(e, DATA_DIR));
  }));
  app.post('/api/cast/approve', route(async (req, res) => {
    const items = req.body?.items;
    if (!Array.isArray(items)) throw fail(400, 'items must be a list');
    res.json(approveIdentities(items));
  }));
  app.post('/api/cast/:id/voice/candidates', route(async (req, res) => {
    const id = String(req.params.id);
    if (!getEntity(id)) throw fail(404, 'no such entity');
    const n = Math.min(6, Math.max(1, parseInt(req.body?.n) || 3));
    const r = await (deps.designCandidates || designCandidates)(id, { n });
    if (r.error) throw fail(502, r.error);
    res.json({ candidates: r.map(c => ({ k: c.k, seed: c.seed, text: c.text, instruct: c.instruct })) });
  }));
  app.post('/api/cast/:id/voice/choose', route(async (req, res) => {
    const id = String(req.params.id);
    if (!getEntity(id)) throw fail(404, 'no such entity');
    const k = parseInt(req.body?.k);
    if (!Number.isFinite(k) || k < 1 || k > 8) throw fail(400, 'k must be a candidate number');
    try { res.json(await (deps.chooseVoice || chooseVoice)(id, k)); }
    catch (e) { console.error(`[cast-routes] choose voice for ${id}: ${e.message}`); throw fail(e.status || 502, e.message); }
  }));
  // A voice candidate's sample, so the panel can play it. Only voice-<k>.<wav|mp3|ogg> inside the person's own folder.
  app.get('/api/cast/:id/voice/candidates/:k/audio', route(async (req, res) => {
    const id = String(req.params.id);
    if (!getEntity(id)) throw fail(404, 'no such entity');
    const k = parseInt(req.params.k, 10);
    if (!Number.isFinite(k) || k < 1 || k > 8) throw fail(400, 'k must be a candidate number');
    const dir = join(DATA_DIR, 'cast', id);
    const name = ['wav', 'mp3', 'ogg'].map(x => `voice-${k}.${x}`).find(f => existsSync(join(dir, f)));
    if (!name) throw fail(404, `no candidate ${k} for ${id}`);
    res.set('Cache-Control', 'no-store');
    res.sendFile(name, { root: dir });
  }));
  app.post('/api/cast/:id/build', route(async (req, res) => {
    const id = String(req.params.id);
    const redo = req.body?.redo == null || req.body.redo === '' ? null : String(req.body.redo);
    const r = (deps.restartBuild || restartBuild)(id, { redo, acceptFace: req.body?.acceptFace === true, ...(deps.makers ? { makers: deps.makers } : {}) });
    res.status(202).json(r);
  }));
  app.get('/api/cast/:id', route(async (req, res) => {
    const e = getEntity(String(req.params.id));
    if (!e) throw fail(404, 'no such entity');
    res.json(withoutFilePaths(e));
  }));
  app.get('/api/cast/:id/log', route(async (req, res) => {
    if (!getEntity(String(req.params.id))) throw fail(404, 'no such entity');
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit) || 100));
    res.json({ log: entityLog(String(req.params.id), { limit }) });
  }));
  app.post('/api/cast/:id/undo-merge', route(async (req, res) => {
    const agentId = req.body?.agentId;
    if (typeof agentId !== 'string' || !agentId) throw fail(400, 'agentId is required');
    if (!getEntity(String(req.params.id))) throw fail(404, 'no such entity');
    try { res.json(undoMerge(String(req.params.id), agentId)); } catch (e) { throw fail(e.status || 400, e.message); }
  }));
  app.post('/api/cast/:id/leave-out', route(async (req, res) => {
    if (!getEntity(String(req.params.id))) throw fail(404, 'no such entity');
    res.json(leaveOut(String(req.params.id)));
  }));
  app.post('/api/cast/:id/export', route(async (req, res) => {
    const id = String(req.params.id);
    if (!getEntity(id)) throw fail(404, 'no such entity');
    res.json(exportEntity(id, join(DATA_DIR, 'cast-exports', id)));
  }));
}

/**
 * Bring an exported person back. The 'cast' series is made sure of first (here, not in store.js, which series.js
 * reaches through voices.js — importing series.js there would make a cycle), so a re-inserted series_cast row is
 * never left without its series.
 */
export function importCastPerson(dir) {
  ensureCastSeries();
  return importEntity(dir);
}

const str = (max, description) => ({ type: 'string', maxLength: max, description });

export function createCastTools({ runner = runAgentAndWait, canceller = cancelRun, place = placeCharacter } = {}) {
  return [
    { name: 'cast.list', group: 'cast', risk: 'safe', description: "The Cast: Chandra's agents as people. Lists everyone, with name, status (proposed, named, building, ready, merged, left_out) and the agent each one is.",
      parameters: { type: 'object', properties: { status: str(20, 'Only people with this status') }, additionalProperties: false },
      execute: async ({ args }) => ({ cast: listEntities({ status: args?.status || undefined }).map(e => ({ id: e.id, name: e.name, status: e.status, agentId: e.agentId, profession: e.components?.identity?.profession || null })) }) },
    { name: 'cast.person', group: 'cast', risk: 'safe', description: 'One person of the Cast: identity, look, and every other component built so far.',
      parameters: { type: 'object', properties: { id: str(120, 'The cast id, e.g. person--mara-quinn') }, required: ['id'], additionalProperties: false },
      execute: async ({ args }) => { const e = getEntity(String(args.id)); return e ? withoutFilePaths(e) : { error: 'no such person' }; } },
    { name: 'cast.place', group: 'cast', risk: 'safe', description: 'Put a person of the Cast into a walkable city page, standing there as a character you can walk up to. Only people who are ready.',
      parameters: { type: 'object', properties: { person: str(120, 'The cast id, e.g. person--mara-quinn'), site: str(120, 'The city page, /sites/<name>'), clip: str(10, 'walk, wave or idle (optional)') }, required: ['person', 'site'], additionalProperties: false },
      execute: async ({ args }) => { try { const r = place({ site: args.site, person: String(args.person), ...(args.clip ? { clip: args.clip } : {}) }); return { placed: r.figure, site: r.site, movedM: r.movedM || 0 }; } catch (e) { return { error: e.message }; } } },
    { name: 'cast.ask', group: 'cast', risk: 'safe', description: 'Ask a person of the Cast a question: it goes to the agent they are, who answers as themselves. Only people who are ready.',
      parameters: { type: 'object', properties: { person: str(120, 'The cast id, e.g. person--mara-quinn'), question: str(2000, 'What to ask') }, required: ['person', 'question'], additionalProperties: false },
      execute: async ({ args }) => {
        const e = getEntity(String(args.person));
        if (!e) return { error: 'no such person' };
        if (e.status !== 'ready') return { error: `${e.name} is not ready to answer (status ${e.status})` };
        if (!e.agentId) return { error: `${e.name} has no agent` };
        const r = await runner('local', e.agentId, String(args.question), undefined, 300_000, { fanout: true });
        if (r.status !== 'done') { try { canceller(r.runId, 'cast.ask: not finished'); } catch (_) { /* already over */ } return { error: `${e.name} did not finish (${r.status}); the run was stopped`, partial: r.lastReply || '' }; }
        return { person: e.name, reply: r.lastReply };
      } },
  ];
}
