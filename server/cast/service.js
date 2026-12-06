// The Cast, phase 1: the naming job, the approval list, leave-out. Vaughn approves every name; nothing here names anyone alone.
import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { QUESTIONS } from '../media/series.js';
import { eligibleAgents } from './agents.js';
import { createEntity, getEntity, listEntities, setComponent, setStatus, logEntity, entityLog } from './store.js';
import { draftSelf } from './self-design.js';

const norm = s => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const IDENTITY_FIELDS = ['name', 'age', 'presentation', 'history', 'profession', 'skills', 'temperament', 'interests'];
const LOOK_KEYS = QUESTIONS.character.map(q => q.key);
const TAKEN_STATUSES = ['named', 'building', 'ready'];
const LIST_FIELDS = new Set(['skills', 'interests']);
const LIST_MAX = 8, ITEM_MAX = 80, SCALAR_MAX = { history: 1200 }, SCALAR_DEFAULT_MAX = 160;

/** An approval edit in the field's own shape; undefined = ignore it. Lists stay lists (a typed "a, b" is split). */
export function normIdentityEdit(k, v) {
  if (v === undefined || v === null) return undefined;
  if (LIST_FIELDS.has(k)) {
    const items = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(',') : null);
    if (!items) return undefined;
    return items.filter(x => typeof x === 'string' || typeof x === 'number').map(x => String(x).trim().slice(0, ITEM_MAX)).filter(Boolean).slice(0, LIST_MAX);
  }
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return undefined;
  return String(v).trim().slice(0, SCALAR_MAX[k] || SCALAR_DEFAULT_MAX);
}

const jobs = new Map();
let running = null;

function takenSet({ redraft = false } = {}) {
  const s = new Set();
  for (const e of listEntities()) {
    if (e.status === 'left_out') continue;
    if (redraft && e.status === 'proposed') continue; // their names are being drafted again
    s.add(e.name);
    if (e.components?.identity?.name) s.add(e.components.identity.name);
  }
  return s;
}

async function runJob(job, agents, opts) {
  const taken = takenSet({ redraft: !!opts.redraft }); // ONE shared set, draftSelf calls run one at a time
  for (const a of agents) {
    let res;
    try { res = await draftSelf(a.id, { chat: opts.chat, isRealPerson: opts.isRealPerson, agents: opts.allAgents, takenNames: taken }); }
    catch (e) { res = { ok: false, problems: [e.message], attempts: 0 }; }
    try {
      const prior = listEntities().find(e => e.agentId === a.id && e.status === 'proposed' && (opts.redraft || !e.components?.identity));
      const id = prior ? prior.id : createEntity({ kind: 'person', name: res.ok ? res.identity.name : (a.name || a.id), agentId: a.id }).id;
      if (res.ok) {
        if (prior) db.prepare('UPDATE entities SET name = ?, updated_at = ? WHERE id = ?').run(res.identity.name, Date.now(), id);
        setComponent(id, 'identity', res.identity);
        setComponent(id, 'look', res.lookAnswers);
        logEntity(id, { component: 'identity', action: 'drafted', detail: { attempts: res.attempts }, job: job.id });
      } else {
        // a failed redraft must not leave the old draft standing (seen live: old colliding names stayed in the list)
        if (prior && opts.redraft && prior.components?.identity) {
          setComponent(id, 'identity', null);
          db.prepare('UPDATE entities SET name = ?, updated_at = ? WHERE id = ?').run(a.name || a.id, Date.now(), id);
        }
        logEntity(id, { component: 'identity', action: 'draft_failed', detail: { problems: res.problems, attempts: res.attempts }, job: job.id });
      }
      job.results.push({ agentId: a.id, entityId: id, ok: !!res.ok, problems: res.problems || [] });
    } catch (e) {
      console.error(`[cast-service] ${a.id}: ${e.message}`);
      job.results.push({ agentId: a.id, entityId: null, ok: false, problems: [e.message] });
    }
    job.done += 1;
  }
}

/** Start the naming job. One at a time: while one runs, its id comes back. `done` resolves when the job ends. */
// redraft: every still-proposed person (none approved) drafts itself again, with the names of approved people and of
// this batch as taken — used after a run whose drafts collided with each other.
export function startNaming({ chat, isRealPerson, agents, redraft = false } = {}) {
  if (running) return { jobId: running.id, done: running.promise, already: true };
  const all = agents; // undefined = the live fleet
  const eligible = eligibleAgents(all);
  const have = new Set(listEntities().filter(e => !(e.status === 'proposed' && (redraft || !e.components?.identity))).map(e => e.agentId).filter(Boolean));
  const todo = eligible.filter(a => !have.has(a.id));
  const job = { id: `naming-${randomUUID().slice(0, 8)}`, status: 'running', done: 0, total: todo.length, startedAt: Date.now(), results: [] };
  jobs.set(job.id, job);
  running = job;
  job.promise = runJob(job, todo, { chat, isRealPerson, allAgents: all, redraft })
    .then(() => { job.status = 'done'; }, e => { job.status = 'error'; job.error = e.message; console.error(`[cast-service] job ${job.id}: ${e.message}`); })
    .finally(() => { running = null; });
  return { jobId: job.id, done: job.promise };
}

export function namingJob(id) {
  const j = jobs.get(id);
  if (!j) return null;
  const { promise, ...rest } = j; // eslint-disable-line no-unused-vars
  return rest;
}

/** For a proposed entity: why its latest draft failed (empty when it did not). A left-out agent still counts as having an entity. */
export function withProblems(e) {
  if (!e || e.status !== 'proposed') return e;
  let problems = [];
  const last = entityLog(e.id, { limit: 50 }).find(l => l.action === 'draft_failed' || l.action === 'drafted');
  if (last && last.action === 'draft_failed') {
    try { const d = JSON.parse(last.detail); if (Array.isArray(d.problems)) problems = d.problems.map(String); } catch (err) { console.error(`[cast-service] bad draft_failed detail for ${e.id}: ${err.message}`); }
  }
  return { ...e, problems };
}

export function pendingIdentities() { return listEntities({ status: 'proposed' }).map(withProblems); }

/** items: [{id, edits?}]. edits: identity fields, and `look` (answers by question key). Returns {named, refused}. */
export function approveIdentities(items) {
  const claimed = new Set();
  for (const e of listEntities()) if (TAKEN_STATUSES.includes(e.status)) claimed.add(norm(e.name));
  let named = 0;
  const refused = [];
  for (const it of Array.isArray(items) ? items : []) {
    const id = it?.id;
    try {
      const e = id ? getEntity(id) : null;
      if (!e) { refused.push({ id, reason: 'no such entity' }); continue; }
      if (e.status !== 'proposed') { refused.push({ id, reason: `already ${e.status}` }); continue; }
      const cur = e.components.identity;
      if (!cur) { refused.push({ id, reason: 'no identity was drafted for this agent' }); continue; }
      const edits = it.edits && typeof it.edits === 'object' ? it.edits : {};
      const identity = { ...cur };
      for (const k of IDENTITY_FIELDS) { const v = normIdentityEdit(k, edits[k]); if (v !== undefined) identity[k] = v; }
      const look = { ...(e.components.look || {}) };
      if (edits.look && typeof edits.look === 'object') for (const k of LOOK_KEYS) if (edits.look[k] !== undefined) look[k] = String(edits.look[k]).trim().slice(0, 160);
      const nm = String(identity.name ?? '').trim();
      if (!nm) { refused.push({ id, reason: 'no name' }); continue; }
      if (claimed.has(norm(nm))) { refused.push({ id, reason: `the name "${nm}" is taken` }); continue; }
      identity.name = nm;
      db.transaction(() => {
        setComponent(id, 'identity', identity);
        setComponent(id, 'look', look);
        db.prepare('UPDATE entities SET name = ?, updated_at = ? WHERE id = ?').run(nm, Date.now(), id);
        setStatus(id, 'named');
        logEntity(id, { component: 'identity', action: 'approved', detail: { edited: Object.keys(edits) } });
      })();
      claimed.add(norm(nm));
      named += 1;
    } catch (e) {
      console.error(`[cast-service] approve ${id}: ${e.message}`);
      refused.push({ id, reason: e.message });
    }
  }
  return { named, refused };
}

export function leaveOut(id) {
  if (!getEntity(id)) throw new Error(`no entity ${id}`);
  setStatus(id, 'left_out');
  return { id, status: 'left_out' };
}
