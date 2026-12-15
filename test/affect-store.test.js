// Affect store (server/affect/store.js): per-agent state in agent_memories, temperament from the linked Cast persona,
// bond kept per person, somatic markers, idle-time decay, and one text-free 'affect' event on the run's receipt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { db } from '../server/db.js';

migrateWorkspaces();
const { createEntity, setComponent } = await import('../server/cast/store.js');
const { personaToCast } = await import('../server/cast/persona.js');
const { CANON_RAW } = await import('../server/cast/canon-data.js');
const { receiptForRun, getReceipt } = await import('../server/fleet/receipts.js');
const { applyAffect, loadAffect, listMarkers, recallFeeling, personaForAgent, MARKER_MAX } = await import('../server/affect/store.js');
const { runOutcomeEvent, feedbackEvent } = await import('../server/affect/appraiser.js');

const canon = Array.isArray(CANON_RAW) ? CANON_RAW : JSON.parse(CANON_RAW);
const tag = `affect-${Date.now()}`;
const T0 = 1_800_000_000_000;
const fail = runOutcomeEvent({ status: 'failed', errorKind: 'external', task: 'deploy the site to the vps' });

function linkPersona(agentId, name) {
  const p = canon.find(c => c.name.startsWith(name));
  const { id } = createEntity({ name: p.name, agentId });
  for (const [k, v] of Object.entries(personaToCast(p).components)) setComponent(id, k, v);
  return p;
}

test('a fresh agent starts calm, with Persona Forge default temperament; loading writes nothing', () => {
  const agent = `${tag}-fresh`;
  const { affect, persona, savedAt } = loadAffect(agent);
  assert.equal(persona, null); assert.equal(savedAt, null);
  assert.equal(affect.dominant(), null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_memories WHERE agent_id = ?').get(agent).n, 0);
});

test('applyAffect saves state that the next load restores, active emotions included', () => {
  const agent = `${tag}-save`;
  const r = applyAffect(agent, fail, { now: T0 });
  assert.equal(r.after.dominant.name, 'fear');
  assert.deepEqual(r.applied.map(a => a.type), ['goal_blocked']);
  const again = loadAffect(agent);
  assert.equal(again.savedAt, T0);
  assert.equal(again.affect.dominant().name, 'fear');
  assert.equal(again.affect.dominant().trigger, 'deploy the site to the vps');
});

test('idle time decays feelings: an hour later the fear is fainter (one tick per minute, capped at 60)', () => {
  const agent = `${tag}-idle`;
  const first = applyAffect(agent, fail, { now: T0 }).after.dominant.intensity;
  const later = applyAffect(agent, [], { now: T0 + 3 * 3600_000 }).after.dominant;
  assert.ok(!later || later.intensity < first * 0.1, `after 60 ticks: ${later?.intensity}`);
});

test('temperament comes from the linked Cast persona: same failure, Kaveri and Ikenna differ', () => {
  const kav = `${tag}-kaveri`, ike = `${tag}-ikenna`;
  linkPersona(kav, 'Kaveri'); linkPersona(ike, 'Ikenna');
  assert.equal(personaForAgent(kav).name, 'Kaveri Raghunathan');
  assert.equal(personaForAgent(kav).traits.rigor, 96);
  const blocked = { type: 'goal_blocked', trigger: 'blocked', appraisal: { goal_relevance: 0.7, likelihood: 0.6, control: 0.5, caused_by_self: 0.5, fairness: 0.4 } };
  assert.equal(applyAffect(kav, blocked, { now: T0 }).after.dominant?.name, 'fear');
  assert.equal(applyAffect(ike, blocked, { now: T0 }).after.dominant?.name, 'curiosity');
});

test('bond is kept per person: praise from one person does not warm the agent to another', () => {
  const agent = `${tag}-bond`;
  applyAffect(agent, [feedbackEvent(1), feedbackEvent(1), feedbackEvent(1)], { userId: 'alice', now: T0 });
  applyAffect(agent, feedbackEvent(-1), { userId: 'bob', now: T0 + 1000 });
  const rows = db.prepare("SELECT value, subject FROM agent_memories WHERE agent_id = ? AND key LIKE 'affect:bond:%' ORDER BY id").all(agent);
  assert.equal(rows.length, 2);
  const [alice, bob] = rows.map(r => JSON.parse(r.value).bond);
  assert.ok(alice > 0.8, `alice ${alice}`); assert.ok(bob < 0.6, `bob ${bob}`);
  assert.ok(rows.every(r => r.subject), 'bond rows carry the person as subject');
  // back to alice: her warmth is restored, not bob's chill
  const r = applyAffect(agent, [], { userId: 'alice', now: T0 + 2000 });
  assert.ok(loadAffect(agent).affect.state().body.bond > 0.8);
  assert.ok(r.after.valence > -0.2);
});

test('somatic markers: remembered with their feeling, recalled for a similar task, capped per agent', () => {
  const agent = `${tag}-marker`;
  applyAffect(agent, fail, { markContext: 'deploy the site to the vps', now: T0 });
  const m = recallFeeling(agent, 'is the vps deploy ready');
  assert.equal(m.emotion, 'fear'); assert.ok(m.valence < 0);
  assert.equal(listMarkers(agent).length, 1);
  applyAffect(`${tag}-calm`, [], { markContext: 'nothing happened', now: T0 });
  assert.equal(listMarkers(`${tag}-calm`).length, 0, 'a neutral moment is not worth a marker');
  for (let i = 0; i < MARKER_MAX + 15; i++) applyAffect(agent, fail, { markContext: `task number ${i}`, now: T0 + i });
  const n = db.prepare("SELECT COUNT(*) n FROM agent_memories WHERE agent_id = ? AND category = 'somatic'").get(agent).n;
  assert.equal(n, MARKER_MAX);
});

test("one agent's feelings never touch another's", () => {
  const a = `${tag}-iso-a`, b = `${tag}-iso-b`;
  applyAffect(a, fail, { now: T0 });
  assert.equal(loadAffect(b).affect.dominant(), null);
});

test('the run receipt gets one affect event with numbers and a hash, never the task text', () => {
  const runId = `${tag}-run`;
  applyAffect(`${tag}-rcpt`, fail, { runId, now: T0 });
  const rec = receiptForRun(runId, { status: 'done', reply: 'ok', agentId: `${tag}-rcpt` });
  assert.ok(rec, 'a receipt was minted from the pending affect event');
  const id = rec.id ?? rec.receiptId ?? rec;
  const stored = JSON.stringify(getReceipt(id) ?? rec);
  assert.match(stored, /"affect"/);
  assert.ok(!stored.includes('deploy the site'), 'no task text on the receipt');
  assert.match(stored, /triggerHash/);
});
