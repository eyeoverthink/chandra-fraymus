// Affect Phase D, pure parts: the prompt part's text (server/affect/prompt.js), who has affect on (hooks.js
// affectEnabled), how a run's end status is read (outcomeOf), the manifest key, and where prompt-budget drops it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { affectText, dialLines, AFFECT_PART_MAX, LEAK_AT, affectPart, personaPart } from '../server/affect/prompt.js';
import { affectEnabled, outcomeOf } from '../server/affect/hooks.js';
import { createAffect } from '../server/affect/engine.js';
import { paramsFromTraits } from '../server/affect/temperament.js';
import { runOutcomeEvent, feedbackEvent } from '../server/affect/appraiser.js';
import { parseManifest } from '../server/fleet/manifest.js';
import { fitPrompt, EXTRA_ORDER } from '../server/fleet/prompt-budget.js';

const snap = a => ({ feel: a.feel(), dials: a.dials(), conflicts: a.conflicts() });
const fearful = (traits = {}) => {
  const a = createAffect(paramsFromTraits({ rigor: 90, skepticism: 90, ...traits }));
  for (let i = 0; i < 3; i++) a.event(runOutcomeEvent({ status: 'failed', errorKind: 'external', task: 'deploy' }));
  return a;
};
const feelWith = (name, intensity) => ({ valence: -0.4, arousal: 0.6, dominant: { name, intensity }, emotions: { [name]: { intensity } }, social: { emotion: 'neutral', intensity: 0, bond: 0.5 } });

test('a calm agent adds no text; a feeling adds one short block that names it', () => {
  assert.equal(affectText(snap(createAffect())), '');
  const a = fearful();
  const t = affectText(snap(a), {});
  assert.ok(t.startsWith("\n\nYour own state right now (not the user's): "), t);
  assert.match(t, new RegExp(a.dominant().name));
  assert.ok(t.length <= AFFECT_PART_MAX, `${t.length} chars`);
});

test('the leak shows only at intensity >= 0.6, never below', () => {
  const leak = 'checks locks twice, then once more';
  assert.ok(affectText({ feel: feelWith('fear', LEAK_AT), dials: {} }, { leak }).includes(leak));
  assert.ok(!affectText({ feel: feelWith('fear', 0.59), dials: {} }, { leak }).includes(leak));
  assert.ok(!affectText({ feel: feelWith('fear', 0.9), dials: {} }, { leak: '' }).includes('Under pressure'));
});

test('never more than 350 characters, however long the leak and contradiction', () => {
  const long = 'x'.repeat(400);
  const d = { risk_budget: 0.1, trust_weight: 0.1, focus: 0.9, patience: 0.1, exploration_rate: 0.9 };
  const t = affectText({ feel: feelWith('fear', 0.95), dials: d, conflicts: { standing: [{ name: 'contradiction', text: long }] } }, { leak: long });
  assert.ok(t.length <= AFFECT_PART_MAX, `${t.length}`);
  assert.match(t, /Ask before any irreversible step/, 'the most protective line survives the cut');
});

test('dial lines only ever ask for more care, at most three, most protective first', () => {
  assert.deepEqual(dialLines({ risk_budget: 0.5, trust_weight: 0.5, focus: 0.5, patience: 0.5, exploration_rate: 0.5 }), []);
  const all = dialLines({ risk_budget: 0.1, trust_weight: 0.1, focus: 0.9, patience: 0.9, exploration_rate: 0.9 });
  assert.equal(all.length, 3);
  assert.equal(all[0], 'Ask before any irreversible step.');
  for (const l of all) assert.doesNotMatch(l, /skip|without asking|no need to ask|ignore|bypass|approv/i, l);
});

test('the feeling toward the person shows (gratitude after praise)', () => {
  const a = createAffect(); a.event(feedbackEvent(1, 'great job'));
  assert.match(affectText(snap(a)), /toward this person: grateful/);
});

test('the persona secret never reaches the affect part, even at full intensity', async () => {
  const { migrateWorkspaces } = await import('../server/db-migrate.js');
  migrateWorkspaces();
  const { createEntity, setComponent } = await import('../server/cast/store.js');
  const { personaToCast } = await import('../server/cast/persona.js');
  const { CANON_RAW } = await import('../server/cast/canon-data.js');
  const { applyAffect } = await import('../server/affect/store.js');
  const canon = Array.isArray(CANON_RAW) ? CANON_RAW : JSON.parse(CANON_RAW);
  const p = canon.find(c => c.secret && c.leak);
  const agentId = `affect-prompt-secret-${Date.now()}`;
  const { id } = createEntity({ name: p.name, agentId });
  for (const [k, v] of Object.entries(personaToCast(p).components)) setComponent(id, k, v);
  const ev = runOutcomeEvent({ status: 'failed', errorKind: 'external', task: 'deploy' });
  applyAffect(agentId, [ev, ev, ev, ev], { now: 1_800_000_000_000 });
  const part = affectPart(agentId);
  assert.equal(part.id, 'affect');
  assert.ok(part.text.length > 0 && part.text.length <= AFFECT_PART_MAX);
  assert.ok(!part.text.includes(p.secret), 'no secret');
  // the persona part is the person themselves (cast.ask's missing piece): their name and voice, in Forge's words
  const pp = personaPart(agentId);
  assert.equal(pp.id, 'persona');
  assert.match(pp.text, new RegExp(`You are ${p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`));
  assert.equal(personaPart(`${agentId}-nobody`), null, 'no linked person, no part');
});

test('affect is off by default; on per agent or by CHANDRA_AFFECT=1; off always wins; never for private or clinical', () => {
  const env0 = {}, env1 = { CHANDRA_AFFECT: '1' };
  assert.equal(affectEnabled({ id: 'a' }, { env: env0 }), false);
  assert.equal(affectEnabled({ id: 'a', affect: true }, { env: env0 }), true);
  assert.equal(affectEnabled({ id: 'a' }, { env: env1 }), true);
  assert.equal(affectEnabled({ id: 'a', affect: false }, { env: env1 }), false);
  for (const privacy of ['pii', 'phi']) assert.equal(affectEnabled({ id: 'a', affect: true, privacy }, { env: env1 }), false, privacy);
  assert.equal(affectEnabled({ id: 'a', affect: true, policy: 'clinical' }, { env: env1 }), false);
  assert.equal(affectEnabled({ id: 'a', affect: true }, { env: env1, privateRun: true }), false, 'a run that inherited privacy');
  assert.equal(affectEnabled({ id: 'a', contextBlocks: ['memory.agent'] }, { env: env1 }), false, 'context_blocks without affect');
  assert.equal(affectEnabled({ id: 'a', contextBlocks: ['affect'] }, { env: env1 }), true);
  assert.equal(affectEnabled(null, { env: env1 }), false);
});

test("a run's end status, read for the appraiser", () => {
  assert.deepEqual(outcomeOf('done'), { status: 'done' });
  assert.deepEqual(outcomeOf('incomplete', 'ran out of steps (12)'), { status: 'step_budget' });
  assert.deepEqual(outcomeOf('incomplete', 'tool error not recovered: x'), { status: 'failed' });
  assert.deepEqual(outcomeOf('error'), { status: 'error' });
  assert.deepEqual(outcomeOf('expired'), { status: 'timeout' });
  for (const s of ['cancelled', 'rejected', 'awaiting_approval', 'running', undefined]) assert.equal(outcomeOf(s), null, String(s));
});

test('manifest: `affect: on | off` is read; absent stays unset (follows CHANDRA_AFFECT)', () => {
  const m = f => parseManifest(`---\nid: x\nname: X\n${f}---\nbe kind\n`, 'x');
  assert.equal(m('affect: on\n').affect, true);
  assert.equal(m('affect: off\n').affect, false);
  assert.equal('affect' in m(''), false);
});

test('prompt budget: affect is extra context, dropped before intelligence and after consciousness; persona last of the extras', () => {
  assert.ok(EXTRA_ORDER.indexOf('consciousness') < EXTRA_ORDER.indexOf('affect'));
  assert.ok(EXTRA_ORDER.indexOf('affect') < EXTRA_ORDER.indexOf('intelligence'));
  assert.equal(EXTRA_ORDER.at(-1), 'persona');
  const parts = ['rules', 'consciousness', 'affect', 'intelligence', 'persona'].map(id => ({ id, text: `${id} `.repeat(300) }));
  const fit = fitPrompt({ parts, tail: '', history: [{ role: 'user', content: 'hi' }], tools: [], budgetTokens: 600 });
  const order = fit.dropped.filter(d => EXTRA_ORDER.includes(d));
  assert.deepEqual(order.slice(0, 3), ['consciousness', 'affect', 'intelligence'], order.join(', '));
  assert.ok(fit.messages[0].content.startsWith('rules'), 'the rules are never dropped');
});
