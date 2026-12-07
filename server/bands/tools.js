/**
 * Bands — agent tools (2026-12-06). Agents read templates and bands, form a band they play in, join or leave one,
 * hand a band work, read a band's record, and propose a new template (a person accepts it before anyone uses it).
 * band.form and band.play are fan-out tools: refused inside a gig (FANOUT_TOOLS in fleet/runtime.js).
 */
import { db } from '../db.js';
import { listTemplates, getTemplate, proposeTemplate, getBand, listBands, listGigs, addMember, removeMember, bandsOfAgent } from './store.js';
import { formBand, queueGig } from './routes.js';
import { MAX_BANDS_PER_AGENT } from './recruit.js';

export const AGENT_FORMS_PER_DAY = 3;
const DAY = 86_400_000;
const STATUSES = ['forming', 'ready', 'playing', 'resting', 'broken_up'];
const brief = b => b && ({ id: b.id, name: b.name, template: b.template_id, status: b.status, members: b.members.map(m => `${m.agent_id} (${m.instrument})`), record: b.record });

async function defaultDeps() {
  const { listAgents } = await import('../fleet/runtime.js');
  const { managerTick } = await import('./manager.js');
  return { agents: () => listAgents('local'), kick: () => setImmediate(() => managerTick().catch(e => console.error('[bands] kick:', e.message))) };
}

export function createBandTools(injected = {}) {
  let depsP = null;
  const deps = async () => ({ ...(injected.agents && injected.kick ? {} : await (depsP ||= defaultDeps())), ...injected });
  const who = ctx => ctx?.agentId || ctx?.agent?.id || 'agent';
  const safe = fn => async (input, ctx) => { try { return await fn(input?.args || {}, ctx); } catch (e) { return { error: e.message }; } };
  const tool = (name, description, parameters, execute, extra = {}) => ({ name, description, group: 'bands', risk: 'low', parameters: { type: 'object', properties: parameters, required: extra.required || [] }, execute: safe(execute), ...extra, required: undefined });

  return [
    tool('band.templates', 'List the band templates (which instruments play, in what order, for what kind of work).', {},
      () => ({ templates: listTemplates().map(t => ({ id: t.id, name: t.name, instruments: t.instruments, rounds: t.rounds, kinds: t.kinds, lesson: t.lesson })) })),
    tool('band.list', 'List bands of agents that play work together round robin, with their records (gigs, mean lift over one agent alone).', { status: { type: 'string', description: 'ready, resting, playing, broken_up' } },
      a => {
        // agents send "ready, resting" or "any": known statuses in the text filter, none known means every band
        const want = String(a.status || '').toLowerCase().split(/[^a-z_]+/).filter(w => STATUSES.includes(w));
        return { bands: listBands().filter(b => !want.length || want.includes(b.status)).slice(0, 30).map(brief) };
      }),
    tool('band.form', 'Form a band from a template; you play in it on the instrument you fit best, the best free agents fill the rest. Optionally hand it work at once.',
      { template: { type: 'string' }, name: { type: 'string' }, work: { type: 'string', description: 'what the band should do first' } },
      async (a, ctx) => {
        const me = who(ctx);
        const today = db.prepare(`SELECT COUNT(*) n FROM bands WHERE formed_by = ? AND formed_at > ?`).get(`agent:${me}`, Date.now() - DAY).n;
        if (today >= AGENT_FORMS_PER_DAY) return { error: `you formed ${today} bands today; the limit is ${AGENT_FORMS_PER_DAY}` };
        if (a.work != null && String(a.work).trim().length < 8) return { error: 'say what the band should do first in at least a few words, or leave work out' };
        const d = await deps();
        const band = await formBand({ template: a.template, name: a.name, formedBy: `agent:${me}`, deps: d, require: [me] });
        let gig = null;
        if (a.work) { gig = queueGig(band.id, { objective: a.work, handedBy: `agent:${me}` }); d.kick(); }
        return { band: brief(band), gig: gig && { id: gig.id, status: gig.status } };
      }, { required: ['template'] }),
    tool('band.join', 'Join a band that has no player for an instrument its template needs.', { bandId: { type: 'string' }, instrument: { type: 'string' } },
      (a, ctx) => {
        const me = who(ctx), b = getBand(a.bandId);
        if (!b || b.status === 'broken_up') return { error: 'no such band, or it broke up' };
        if (!getTemplate(b.template_id).instruments.includes(a.instrument)) return { error: `${b.name} has no ${a.instrument}` };
        if (b.members.some(m => m.instrument === a.instrument)) return { error: `${a.instrument} is already played in ${b.name}` };
        if (bandsOfAgent(me) >= MAX_BANDS_PER_AGENT) return { error: `you are already in ${MAX_BANDS_PER_AGENT} bands` };
        addMember(b.id, me, a.instrument);
        return { band: brief(getBand(b.id)) };
      }, { required: ['bandId', 'instrument'] }),
    tool('band.leave', 'Leave a band (a band with fewer than two members breaks up).', { bandId: { type: 'string' } },
      (a, ctx) => { removeMember(a.bandId, who(ctx)); return { band: brief(getBand(a.bandId)) }; }, { required: ['bandId'] }),
    tool('band.play', 'Hand a ready band a piece of work; it plays next, each member in turn.', { bandId: { type: 'string' }, objective: { type: 'string' }, goalId: { type: 'string' } },
      async (a, ctx) => { const gig = queueGig(a.bandId, { objective: a.objective, goalId: a.goalId, handedBy: `agent:${who(ctx)}` }); (await deps()).kick(); return { gig: { id: gig.id, status: gig.status } }; },
      { required: ['bandId'] }),
    tool('band.record', "Read a band's record and its last gigs (quality, lift over one agent alone); bandId \"all\" reads every band.", { bandId: { type: 'string' } },
      a => {
        const gigsOf = (id, n) => listGigs(id, { limit: n }).map(g => ({ id: g.id, objective: g.objective.slice(0, 160), status: g.status, quality: g.quality, lift: g.lift }));
        // "all" (or no id): every band's record with its last three gigs
        if (!a.bandId || /^(all|every|\*)$/i.test(String(a.bandId).trim())) return { bands: listBands().slice(0, 30).map(b => ({ ...brief(b), gigs: gigsOf(b.id, 3) })) };
        const b = getBand(a.bandId);
        return b ? { band: brief(b), gigs: gigsOf(b.id, 10) } : { error: `no such band: ${a.bandId} — band.list shows the bands, or pass "all"` };
      },
      { required: ['bandId'] }),
    tool('band.propose_template', 'Propose a new band template (instruments in playing order); a person accepts it before anyone uses it.',
      { name: { type: 'string' }, instruments: { type: 'array', items: { type: 'string' } }, kinds: { type: 'array', items: { type: 'string' } }, rounds: { type: 'number' }, lesson: { type: 'string', description: 'why this line-up should work' } },
      (a, ctx) => ({ template: proposeTemplate({ ...a, proposedBy: `agent:${who(ctx)}` }), note: 'proposed; a person accepts it in the Bands panel before it is used' }),
      { required: ['name', 'instruments'] }),
  ];
}
