// Affect Phase E with the database: sleep (markers fade, one dream line a day), the affect.changed bus event (names and
// numbers, never the task), the fleet mood the CTRNN feedback blends in, and the memory settings the dials reach.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateWorkspaces } from '../server/db-migrate.js';
import { db } from '../server/db.js';

migrateWorkspaces();
const { applyAffect, listMarkers } = await import('../server/affect/store.js');
const { runOutcomeEvent } = await import('../server/affect/appraiser.js');
const { consolidateAffect, dreamLine, FADE } = await import('../server/affect/dream.js');
const { fleetMood, blendFleetMood } = await import('../server/affect/fleet-mood.js');
const { history } = await import('../server/fleet/bus.js');
const { autoStoreFromCompletion, buildPromptContext, storeMemory } = await import('../server/fleet/agent-memory.js');

const tag = `sleep-${Date.now()}`;
const T0 = Date.UTC(2026, 11, 10, 3, 0, 0);
const fail = task => runOutcomeEvent({ status: 'failed', errorKind: 'external', task });
const win = task => runOutcomeEvent({ status: 'done', quality: 0.95, task });

test('sleep: markers fade x0.9, the strongest becomes one dream line, once a day', () => {
  const agent = `${tag}-dreamer`;
  applyAffect(agent, [fail('deploy the site to the vps'), fail('deploy the site to the vps')], { markContext: 'deploy the site to the vps', now: T0 });
  applyAffect(agent, [win('write the weekly report')], { markContext: 'write the weekly report', now: T0 + 60_000 });
  const before = listMarkers(agent);
  assert.equal(before.length, 2);
  const r = consolidateAffect({ now: T0 + 3_600_000 });
  const mine = r.lines.find(l => l.agentId === agent);
  assert.ok(mine, 'a dream line');
  const after = listMarkers(agent);
  for (const m of after) {
    const b = before.find(x => x.hash === m.hash);
    assert.ok(Math.abs(m.intensity - b.intensity * FADE) < 1e-5, `faded ${b.intensity} -> ${m.intensity}`);
    assert.equal(m.valence, b.valence, 'the lesson (valence) stays');
  }
  assert.deepEqual(after.map(m => m.hash), before.map(m => m.hash), 'markers keep their order');
  const strongest = before.reduce((s, m) => (Math.abs(m.valence) * m.intensity > Math.abs(s.valence) * s.intensity ? m : s));
  assert.equal(mine.line, dreamLine(strongest, T0 + 3_600_000));
  // the same day again: nothing fades twice
  consolidateAffect({ now: T0 + 7_200_000 });
  assert.deepEqual(listMarkers(agent).map(m => m.intensity), after.map(m => m.intensity));
  // the next day: it fades again
  consolidateAffect({ now: T0 + 26 * 3_600_000 });
  assert.ok(listMarkers(agent)[0].intensity < after[0].intensity);
  // the agent reads the dream line in its memory; the raw markers stay hidden
  const block = buildPromptContext(agent, 'anything');
  assert.match(block, /\[dream\] dream:affect:2026-12-10: Still /);
  assert.ok(!block.includes('somatic:'));
});

test('sleep leaves agents without markers alone', () => {
  const agent = `${tag}-plain`;
  storeMemory(agent, 'fact', 'k', 'v');
  consolidateAffect({ now: T0 });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM agent_memories WHERE agent_id = ? AND category = 'dream'").get(agent).n, 0);
});

test('dream lines are built from the marker alone, clipped, and none for a neutral one', () => {
  assert.equal(dreamLine({ emotion: 'neutral', context: 'x' }), null);
  const l = dreamLine({ emotion: 'fear', context: `deploy ${'y'.repeat(200)}` }, T0);
  assert.ok(l.startsWith('Still worried about "deploy'));
  assert.ok(l.length < 140, l);
});

test('the bus hears affect.changed when the dominant feeling flips, with names and numbers only', () => {
  const agent = `${tag}-bus`;
  const n0 = history('affect.changed', { limit: 500 }).length;
  applyAffect(agent, [fail('rotate the secret production keys')], { now: T0 });
  const msgs = history('affect.changed', { limit: 500 });
  assert.equal(msgs.length, n0 + 1);
  const m = msgs.find(x => x.from === agent || x.from_agent === agent) || msgs.at(-1);
  const payload = typeof m.payload === 'string' ? JSON.parse(m.payload) : m.payload;
  assert.equal(payload.agentId, agent);
  assert.equal(payload.from, null);
  assert.ok(payload.to);
  assert.ok(!JSON.stringify(m).includes('secret production'), 'no task words');
  // the same feeling again: no flip, no message
  applyAffect(agent, [fail('rotate the secret production keys')], { now: T0 + 1000 });
  assert.equal(history('affect.changed', { limit: 500 }).length, n0 + 1);
});

test("fleet mood: the mean of recently saved agent states; blended at 30% into the user's mood; none when no state is recent", () => {
  const far = T0 + 10 * 86_400_000;
  assert.equal(fleetMood({ now: far }), null, 'nothing saved in the last hour');
  const agent = `${tag}-fleet`;
  applyAffect(agent, [win('ship it')], { now: far });
  const f = fleetMood({ now: far + 1000 });
  assert.ok(f && f.agents >= 1 && f.valence > 0, JSON.stringify(f));
  const user = { primary: 'sadness', valence: -0.5, arousal: 0.2 };
  const b = blendFleetMood(user, { agents: 1, valence: 0.5, arousal: 0.8 });
  assert.ok(Math.abs(b.valence - (-0.2)) < 1e-9 && Math.abs(b.arousal - 0.38) < 1e-9, JSON.stringify(b));
  assert.equal(blendFleetMood(user, null), user, 'no fleet mood: unchanged');
  assert.equal(blendFleetMood(null, f), null);
});

test('memory: detail "more" keeps twice the excerpt; the relevant count follows the scope (2..8), default 6', () => {
  const agent = `${tag}-mem`;
  const task = `t ${'a'.repeat(600)}`, result = `r ${'b'.repeat(1500)}`;
  autoStoreFromCompletion(agent, task, result, { detail: 'more' });
  const rows = db.prepare("SELECT category, value FROM agent_memories WHERE agent_id = ? ORDER BY id").all(agent);
  assert.equal(rows.find(r => r.category === 'interaction').value.length, 400);
  assert.equal(rows.find(r => r.category === 'outcome').value.length, 1000);
  const agent2 = `${tag}-mem2`;
  autoStoreFromCompletion(agent2, task, result);
  const rows2 = db.prepare("SELECT category, value FROM agent_memories WHERE agent_id = ? ORDER BY id").all(agent2);
  assert.equal(rows2.find(r => r.category === 'interaction').value.length, 200, 'default unchanged');
  assert.equal(rows2.find(r => r.category === 'outcome').value.length, 500);
  // never stores a reply the run would not store anyway
  const agent3 = `${tag}-mem3`;
  autoStoreFromCompletion(agent3, task, result, { detail: 'more', storeResult: false });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM agent_memories WHERE agent_id = ? AND category = 'outcome'").get(agent3).n, 0);

  const agent4 = `${tag}-recall`;
  const extras = ['tulips bulbs', 'compost heap', 'rain barrel', 'seed swap', 'pruning shears', 'greenhouse heater', 'apple orchard', 'bee hives', 'herb spiral', 'pond liner', 'mulch delivery', 'trellis repair'];
  // distinct wording: the search drops near-duplicates (more than 85% shared words)
  extras.forEach((x, i) => storeMemory(agent4, 'fact', `garden-${i}`, `garden club meet note: ${x} ${['north', 'south', 'east', 'west'][i % 4]} plot ${'abcdefghijkl'[i]}`));
  const about = n => Number((buildPromptContext(agent4, 'when does the garden club meet', n === undefined ? {} : { relevant: n }).match(/About this task \((\d+)\)/) || [])[1] || 0);
  assert.equal(about(), 6);
  assert.equal(about(8), 8);
  assert.equal(about(4), 4);
  assert.equal(about(50), 8, 'clamped');
});
