/**
 * Bands — the manager (2026-12-06). One loop, one gig at a time across the whole system. Each tick:
 *   gates (protocol lockdown, resource pressure, strategy suppression, the goal executor busy, a gig playing)
 *   → a gig a PERSON handed in plays first (never refused by the budget, pressure or strategy)
 *   → resource pressure and strategy gates; then a gig an AGENT handed in (counted against the budget)
 *   → the daily budget for gigs the manager starts (tunable band.gigs_per_day)
 *   → the BANDLEADER: an agent chosen by meaning for the waiting work sees the templates, instruments, candidate agents
 *     and waiting work, and answers which work, which band (existing or new), which members and what name — or pass
 *   → code checks the answer (recruit.validateLeaderAnswer), fills dropped slots (pickMembers), forms the band (at most
 *     BAND_FORMS_PER_DAY new bands a day) and plays the gig.
 * The agents decide; code keeps them inside the limits learned this week (no storms, no unbounded fan-out).
 */
import { db } from '../db.js';
import { listTemplates, listInstruments, listBands, createBand, createGig, getBand, getTemplate, chemistryOf, updateGig, breakUp } from './store.js';
import { BAND_IDLE_MS } from './review.js';
import { pickMembers, validateLeaderAnswer, MAX_BANDS_PER_AGENT } from './recruit.js';
import { playGig, isGigPlaying } from './gig.js';

export const BAND_TICK_MS = Math.max(60_000, parseInt(process.env.BAND_TICK_MS, 10) || 15 * 60_000);
export const BAND_FORMS_PER_DAY = Math.max(0, parseInt(process.env.BAND_FORMS_PER_DAY, 10) || 3);
const DAY = 86_400_000;
const now = () => Date.now();
const state = { running: false, ticks: 0, last: null, lastError: null };
let timer = null;

const PRIORITY = `CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END`;
/** Up to 10 waiting goals (by priority) and one batch of up to 5 waiting dreams. */
export function waitingWork() {
  const out = [];
  try {
    for (const g of db.prepare(`SELECT id, objective FROM goal_proposals WHERE status = 'proposed' ORDER BY ${PRIORITY}, created_at LIMIT 10`).all())
      out.push({ kind: 'goal', id: g.id, objective: g.objective });
  } catch (e) { if (!/no such table/.test(e.message)) console.error('[bands] goals:', e.message); }
  try {
    const d = db.prepare(`SELECT id, title FROM research_items WHERE source = 'dream' AND status = 'dream_new' ORDER BY published_at ASC LIMIT 5`).all();
    if (d.length) out.push({ kind: 'dream', id: `dreams:${d[0].id}`, ids: d.map(x => x.id),
      objective: `Turn these waiting dreams (lessons the system learned about itself) into concrete experiments, code fixes or ideas, or say why one adds nothing: ${d.map(x => `[${x.id}] ${x.title}`).join(' | ')}` });
  } catch (e) { if (!/no such table/.test(e.message)) console.error('[bands] dreams:', e.message); }
  return out;
}

export function leaderMessages({ leader, templates, instruments, candidates, work, bands }) {
  const system = `You are ${leader}, the bandleader for Chandra's agents. Agents form bands: each member plays one instrument (a part) and the work passes round robin.
Choose ONE piece of waiting work that a band would do better than one agent alone, and the band to play it: an existing ready band (give its bandId) or a new one from a template (give the template, a short band name, and one member per instrument chosen from the candidates by their skills). Answer {"pass": true} if no piece of work needs a band.
A band's record compares its results with one agent alone on the same kind of work; bands that do worse break up.
Answer JSON only: {"workId": "...", "bandId": "...optional", "template": "...", "name": "...", "members": [{"agentId": "...", "instrument": "..."}]} or {"pass": true}.`;
  const user = [
    `TEMPLATES:\n${templates.map(t => `- ${t.id}: ${t.instruments.join(' -> ')} x${t.rounds} round(s); for ${t.kinds.join('/')}. ${t.lesson}`).join('\n')}`,
    `INSTRUMENTS:\n${instruments.map(i => `- ${i.id}: ${i.part}`).join('\n')}`,
    `READY BANDS:\n${bands.length ? bands.map(b => `- ${b.id} "${b.name}" (${b.template_id}): ${b.members.map(m => `${m.agent_id} on ${m.instrument}`).join(', ')}; ${b.record.gigs} gigs, mean lift ${b.record.meanLift == null ? 'unrated' : b.record.meanLift.toFixed(2)}`).join('\n') : '(none)'}`,
    `CANDIDATE AGENTS:\n${candidates.map(a => `- ${a.id}: ${a.name || a.id} — ${String(a.role || '').slice(0, 80)}. ${String(a.description || '').slice(0, 120)}`).join('\n')}`,
    `WAITING WORK:\n${work.map(w => `- ${w.id} (${w.kind}): ${String(w.objective).slice(0, 300)}`).join('\n')}`,
  ].join('\n\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function parseAnswer(text) {
  if (text && typeof text === 'object') return text;
  const s = String(text || ''); const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

const isRetiredDb = id => { try { return !!db.prepare('SELECT 1 FROM agent_retirements WHERE agent_id = ? AND restored_at IS NULL').get(id); } catch { return false; } };

async function defaultDeps() {
  const { listAgents } = await import('../fleet/runtime.js');
  const { chatOllama } = await import('../commerce/shared.js');
  const { tunable } = await import('../intelligence/tunables.js');
  const { isResourceConstrained } = await import('../intelligence/resource-envelope.js');
  const { isActionSuppressed } = await import('../intelligence/adaptive-strategy.js');
  const { autonomyPaused } = await import('../awareness/protocol-engine.js');
  const { getGoalExecutorStatus } = await import('../intelligence/goal-executor.js');
  const { selectAgentsByMeaning } = await import('../intelligence/swarm.js');
  return {
    agents: listAgents('local'),
    chat: (messages) => chatOllama(messages, { format: 'json', priority: 'goal', label: 'bands:leader', temperature: 0.3 }),
    budget: () => tunable('band.gigs_per_day', 12),
    gates: { paused: autonomyPaused, constrained: isResourceConstrained, suppressed: () => isActionSuppressed('band'), executorBusy: () => !!getGoalExecutorStatus()?.inFlight },
    leaderAgent: async (work, agents) => (await selectAgentsByMeaning(work[0]?.objective || 'lead a band', 1, { agents }))[0]?.id || 'fraymus_prime',
  };
}

let ticking = false;
/** Bands that have not played for BAND_IDLE_MS break up, so they do not hold their members' three band slots forever. */
export function breakUpIdleBands({ at = now() } = {}) {
  let n = 0;
  for (const b of db.prepare(`SELECT b.id, b.formed_at, (SELECT MAX(COALESCE(finished_at, created_at)) FROM band_gigs g WHERE g.band_id = b.id) last FROM bands b WHERE b.status NOT IN ('broken_up', 'playing')`).all()) {
    if (at - (b.last || b.formed_at) > BAND_IDLE_MS) { breakUp(b.id, 'idle: no gig for 7 days'); n++; }
  }
  return n;
}

export async function managerTick(injected = {}) {
  if (ticking) return { skipped: 'tick_in_flight' };
  ticking = true;
  try { return await tickOnce(injected); } finally { ticking = false; }
}

async function playSafely(d, gigId) {
  try { return await d.play(gigId); }
  catch (e) {   // a gig that throws is failed, so it cannot stay first in the queue and block every later tick
    try { updateGig(gigId, { status: 'failed', result: `could not be played: ${e.message}`.slice(0, 500), finished_at: now() }); } catch (e2) { console.error('[bands] fail gig:', e2.message); }
    return { error: e.message };
  }
}

async function tickOnce(injected) {
  const d = { play: playGig, retired: isRetiredDb, ...(injected.chat ? {} : await defaultDeps()), ...injected };
  const result = r => { state.last = { at: now(), ...r }; return r; };
  const g = d.gates;
  try { state.idleBrokenUp = (state.idleBrokenUp || 0) + breakUpIdleBands(); } catch (e) { console.error('[bands] idle sweep:', e.message); }
  if (g.paused()) return result({ skipped: 'protocol_lockdown' });
  if (isGigPlaying()) return result({ skipped: 'gig_playing' });
  if (g.executorBusy()) return result({ skipped: 'executor_busy' });

  // a gig a person handed in plays first, whatever the budget, pressure or strategy
  const person = db.prepare(`SELECT id FROM band_gigs WHERE status = 'queued' AND handed_by = 'person' ORDER BY created_at LIMIT 1`).get();
  if (person) { const r = await playSafely(d, person.id); return result({ played: person.id, handedIn: true, ...(r?.error ? { error: r.error } : {}) }); }

  if (g.constrained()) return result({ skipped: 'resource_constrained' });
  if (g.suppressed()) return result({ skipped: 'suppressed_by_strategy' });
  // the budget counts every gig started in 24 h that a person did not hand in (the manager's and agents')
  const spent = db.prepare(`SELECT COUNT(*) n FROM band_gigs WHERE COALESCE(handed_by, '') <> 'person' AND started_at > ?`).get(now() - DAY).n;
  if (spent >= d.budget()) return result({ skipped: 'daily_budget_spent', spent });

  const byAgent = db.prepare(`SELECT id FROM band_gigs WHERE status = 'queued' AND handed_by LIKE 'agent:%' ORDER BY created_at LIMIT 1`).get();
  if (byAgent) { const r = await playSafely(d, byAgent.id); return result({ played: byAgent.id, handedIn: true, ...(r?.error ? { error: r.error } : {}) }); }

  const work = waitingWork();
  if (!work.length) return result({ skipped: 'no_work' });
  const templates = listTemplates({ status: 'active' });
  const ready = listBands({ status: 'ready' }).concat(listBands({ status: 'resting' }).filter(b => (b.rest_until || 0) <= now()));
  const candidates = d.agents.filter(a => a?.id && !d.retired(a.id)).slice(0, 40);
  const full = id => db.prepare(`SELECT COUNT(*) n FROM band_members m JOIN bands b ON b.id = m.band_id WHERE m.agent_id = ? AND m.left_at IS NULL AND b.status <> 'broken_up'`).get(id).n >= MAX_BANDS_PER_AGENT;

  const leader = await d.leaderAgent(work, candidates);
  let answer = null, fixes = [];
  try { answer = parseAnswer(await d.chat(leaderMessages({ leader, templates, instruments: listInstruments(), candidates, work, bands: ready }))); }
  catch (e) { fixes.push(`the bandleader could not be asked (${e.message}); fallback to the code's choice`); }
  let checked = answer ? validateLeaderAnswer(answer, { agents: d.agents, templates, work, retired: d.retired, full }) : null;
  if (checked?.ok && checked.pass) return result({ skipped: 'leader_passed', leader });
  const usedFallback = !checked?.ok;
  if (usedFallback) {
    if (answer) fixes.push(`the bandleader's answer was not usable (${(checked?.fixes || ['not JSON']).join('; ')}); fallback to the code's choice`);
    else if (!fixes.length) fixes.push('the bandleader gave no JSON; fallback to the code\'s choice');
    const piece = work[0];
    const tpl = templates.find(t => t.kinds.includes(piece.kind)) || templates[0];
    checked = { ok: true, plan: { workId: piece.id, work: piece, templateId: tpl.id, name: `${tpl.name} ${(now() / 1000 | 0) % 1000}`, members: [] }, fixes: [] };
  }
  fixes.push(...checked.fixes);
  const plan = checked.plan;

  // the bandleader's answer took time: someone may have started work meanwhile
  if (isGigPlaying() || g.executorBusy()) return result({ skipped: 'busy_after_choosing', fixes });
  let band = answer?.bandId ? ready.find(b => b.id === answer.bandId) : null;
  if (answer?.bandId && !band) fixes.push(`band ${answer.bandId} is not ready; forming a new one`);
  let formed = null;
  if (!band) {
    const formedToday = db.prepare(`SELECT COUNT(*) n FROM bands WHERE formed_by IN ('manager', 'bandleader') AND formed_at > ?`).get(now() - DAY).n;
    if (formedToday >= BAND_FORMS_PER_DAY) return result({ skipped: 'form_limit', formedToday, fixes });
    const tpl = getTemplate(plan.templateId);
    const have = new Set(plan.members.map(m => m.instrument));
    const rest = await pickMembers({ ...tpl, instruments: tpl.instruments.filter(i => !have.has(i)) }, { agents: candidates, score: d.score, retired: d.retired, full, exclude: plan.members.map(m => m.agentId) });
    const members = [...plan.members, ...rest.members.map(m => ({ agentId: m.agentId, instrument: m.instrument }))];
    if (rest.missing.length) return result({ skipped: 'no_players', missing: rest.missing, fixes });
    // the same line-up already playing together is that band, never a duplicate (live 2026-12-06: two identical
    // "Dream Translator Band"s, which also used up their members' three band slots)
    const key = ms => ms.map(m => `${m.agentId || m.agent_id}:${m.instrument}`).sort().join('|');
    const same = listBands().find(b => b.status !== 'broken_up' && b.template_id === tpl.id && key(b.members) === key(members));
    if (same) {
      if (same.status === 'ready' || (same.status === 'resting' && (same.rest_until || 0) <= now())) { band = same; fixes.push(`the same line-up already plays as ${same.name}; it gets the gig`); }
      else return result({ skipped: 'same_band_busy', band: same.id, fixes });
    } else {
      band = createBand({ name: plan.name, templateId: tpl.id, formedBy: usedFallback ? 'manager' : 'bandleader', members });
      formed = band.id;
    }
  }
  const piece = plan.work;
  const gig = createGig({ bandId: band.id, workKind: piece.kind, workId: piece.kind === 'dream' ? piece.ids.join(',') : piece.id, objective: piece.objective });
  const r = await playSafely(d, gig.id);
  return result({ played: gig.id, formed, band: band.id, leader, fixes, ...(r?.error ? { error: r.error } : {}) });
}

export function startBandManager() {
  if (process.env.NODE_TEST_CONTEXT || process.env.BANDS_ENABLED === '0' || timer) return bandManagerStatus();
  state.running = true;
  const tick = () => { state.ticks++; managerTick().catch(e => { state.lastError = e.message; console.error('[bands] tick:', e.message); }); };
  timer = setInterval(tick, BAND_TICK_MS); timer.unref?.();
  setTimeout(tick, 5 * 60_000).unref?.();   // first tick 5 min after start
  return bandManagerStatus();
}
export function stopBandManager() { if (timer) { clearInterval(timer); timer = null; } state.running = false; return bandManagerStatus(); }
export function bandManagerStatus() {
  let today = 0, playingNow = null;
  try { today = db.prepare(`SELECT COUNT(*) n FROM band_gigs WHERE created_at > ?`).get(now() - DAY).n; } catch { /* table not created yet */ }
  try { playingNow = db.prepare(`SELECT g.id, g.objective, b.name FROM band_gigs g JOIN bands b ON b.id = g.band_id WHERE g.status = 'playing' LIMIT 1`).get() || null; } catch { /* idem */ }
  return { ...state, tickMs: BAND_TICK_MS, formsPerDay: BAND_FORMS_PER_DAY, gigsToday: today, playing: isGigPlaying(), playingNow };
}
