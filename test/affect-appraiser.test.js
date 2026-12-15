// Affect appraiser (server/affect/appraiser.js): Chandra's measured signals -> engine events, table-driven, and what
// each event makes a default agent feel. Pure: no DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runOutcomeEvent, feedbackEvent, userMessageEvent, trustEvent, noveltyEvent, gutFeelingEvent } from '../server/affect/appraiser.js';
import { createAffect } from '../server/affect/engine.js';
import { paramsFromTraits } from '../server/affect/temperament.js';

const feels = ev => { const a = createAffect(); a.event(ev); return a; };
const top = ev => feels(ev).dominant()?.name ?? null;

test('run outcomes: good work -> joy/pride, poor work -> sadness, failures by cause', () => {
  assert.equal(runOutcomeEvent({ status: 'done', quality: 0.9 }).type, 'goal_progress');
  assert.ok(['joy', 'pride'].includes(top(runOutcomeEvent({ status: 'done', quality: 0.9, task: 'write the report' }))));
  const poor = runOutcomeEvent({ status: 'done', quality: 0.2 });
  assert.equal(poor.type, 'poor_result'); assert.ok(poor.appraisal.desirability < 0);
  assert.equal(top(poor), 'sadness');
  const ext = runOutcomeEvent({ status: 'failed', errorKind: 'external' }), own = runOutcomeEvent({ status: 'failed', errorKind: 'own' });
  assert.equal(ext.type, 'goal_blocked');
  assert.ok(ext.appraisal.control < own.appraisal.control && ext.appraisal.caused_by_self < own.appraisal.caused_by_self);
  assert.equal(top(ext), 'fear', 'an outside failure it cannot control is worrying');
  for (const status of ['error', 'timeout', 'budget', 'blocked']) assert.equal(runOutcomeEvent({ status }).type, 'goal_blocked', status);
  assert.equal(runOutcomeEvent({ status: 'cancelled' }), null);
  assert.equal(runOutcomeEvent({}), null);
  assert.equal(runOutcomeEvent({ status: 'done' }).appraisal.likelihood, 0.6, 'unscored done run: a modest success');
});

test('run outcome trigger is the task, trimmed and one line', () => {
  const ev = runOutcomeEvent({ status: 'done', quality: 0.8, task: `  deploy\n\n the   site ${'x'.repeat(400)}` });
  assert.ok(ev.trigger.startsWith('deploy the site')); assert.ok(ev.trigger.length <= 160); assert.ok(!ev.trigger.includes('\n'));
});

test('feedback: praise warms the bond and brings gratitude; criticism cools it', () => {
  const up = feedbackEvent(1, 'great job'), down = feedbackEvent(-1);
  assert.equal(up.type, 'praise'); assert.equal(down.type, 'criticism'); assert.equal(up.bondDelta, 0.15); assert.equal(down.bondDelta, -0.15);
  assert.equal(feels(feedbackEvent(0.5)).feel().social.emotion, 'shared_joy', 'mild praise: shared joy');
  assert.equal(feels(up).feel().social.emotion, 'gratitude');
  const crit = feels(down);
  assert.equal(crit.feel().social.emotion, 'guilt');
  assert.ok(crit.feel().valence < 0);
  assert.equal(feedbackEvent(0), null);
  assert.equal(feedbackEvent(5).userValence, 1, 'rating clamped');
});

test("user message: a strong reading moves empathy; anger at the agent reads as unfair; weak readings change nothing", () => {
  assert.equal(userMessageEvent({ intensity: 0.1, sentiment: -1 }), null);
  assert.equal(userMessageEvent(null), null);
  const sad = userMessageEvent({ primary: 'sadness', intensity: 0.8, sentiment: -0.9 });
  assert.equal(sad.userValence, -0.9);
  assert.equal(feels(sad).feel().social.emotion, 'compassion');
  assert.equal(userMessageEvent({ primary: 'anger', intensity: 0.8, sentiment: -0.5 }).appraisal.fairness, 0.3);
  assert.equal(userMessageEvent({ primary: 'joy', intensity: 0.8, sentiment: 0.5, sarcasm: true }).appraisal.likelihood, 0.3);
  assert.equal(userMessageEvent({ primary: 'joy', intensity: 0.8, valence: 0.6 }).userValence, 0.6, 'feel().valence works too');
});

test('trust: social only, and no stray surprise even for the most chaotic agent', () => {
  assert.equal(trustEvent('success').bondDelta, 0.05);
  assert.equal(trustEvent('failure').bondDelta, -0.05);
  assert.equal(trustEvent('unknown'), null);
  const wild = createAffect(paramsFromTraits({ chaos: 100 }));
  const r = wild.event(trustEvent('success'));
  assert.deepEqual(r.added, {}, 'no emotion from a trust nudge');
});

test('novelty: unfamiliar tasks wake curiosity in a chaotic agent; familiar ones are routine; the middle is nothing', () => {
  assert.equal(noveltyEvent(0.1).type, 'novel_input');
  assert.equal(noveltyEvent(0.95).type, 'routine');
  assert.equal(noveltyEvent(0.6), null);
  assert.equal(noveltyEvent(null), null);
  assert.equal(noveltyEvent('nope'), null);
  const curious = createAffect(paramsFromTraits({ chaos: 100 }));
  curious.event(noveltyEvent(0.05, 'a new kind of task'));
  assert.ok(curious.feel().emotions.curiosity, 'chaos 100 is curious about the unfamiliar');
  assert.ok(curious.feel().valence >= 0, 'and not unsettled by it');
});

test('gut feeling: a remembered fear echoes faintly as fear, a remembered pride as a positive feeling', () => {
  const fearMarker = { context: 'deploy to vps', valence: -0.6, emotion: 'fear', intensity: 0.7 };
  const ev = gutFeelingEvent(fearMarker);
  assert.ok(ev.appraisal.desirability < 0 && ev.appraisal.desirability > -0.4, `faint: ${ev.appraisal.desirability}`);
  assert.ok(ev.trigger.startsWith('remembered: deploy to vps'));
  assert.ok(gutFeelingEvent({ context: 'x', valence: 0.5, emotion: 'pride', intensity: 0.6 }).appraisal.desirability > 0);
  assert.equal(gutFeelingEvent({ context: 'x', valence: 0.01, emotion: 'joy' }), null, 'too faint');
  assert.equal(gutFeelingEvent({ context: 'x', valence: 0.5, emotion: 'neutral' }), null);
  assert.equal(gutFeelingEvent(null), null);
});
