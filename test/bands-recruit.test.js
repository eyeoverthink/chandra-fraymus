// Bands, Task 2: recruiting by instrument, and checking a bandleader's answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureBandSchema, getTemplate, createBand, listTemplates } from '../server/bands/store.js';
import { pickMembers, validateLeaderAnswer } from '../server/bands/recruit.js';

ensureBandSchema();
const agents = [
  { id: 'coder', name: 'Coder', role: 'writes code and fixes bugs', description: 'builder' },
  { id: 'tester', name: 'Tester', role: 'tests and verifies', description: 'checker' },
  { id: 'scout', name: 'Scout', role: 'researches sources', description: 'researcher' },
  { id: 'old', name: 'Old', role: 'writes code', description: 'builder' },
];
// a stand-in for meaning: 1 when the agent's description names the instrument, else 0.1
const score = async (agent, instrument) => (agent.description === instrument.id ? 1 : 0.1);

test('pickMembers fills every instrument with a distinct, non-retired agent', async () => {
  const r = await pickMembers(getTemplate('fix-it-duo'), { agents, score, retired: id => id === 'old' });
  assert.deepEqual(r.members.map(m => [m.instrument, m.agentId]), [['builder', 'coder'], ['checker', 'tester']]);
  assert.deepEqual(r.missing, []);
});

test('an agent already in 3 bands is skipped', async () => {
  for (let i = 0; i < 3; i++) createBand({ name: `T${i}`, templateId: 'fix-it-duo', members: [{ agentId: 'coder', instrument: 'builder' }, { agentId: `q${i}`, instrument: 'checker' }] });
  const r = await pickMembers(getTemplate('fix-it-duo'), { agents, score, retired: () => false });
  assert.equal(r.members.find(m => m.instrument === 'builder').agentId, 'old');
});

test('an instrument nobody matches is listed as missing', async () => {
  const r = await pickMembers(getTemplate('studio-band'), { agents, score, retired: () => false });
  assert.ok(r.missing.includes('producer') && r.missing.includes('narrator'));
});

test('validateLeaderAnswer drops unknown, retired and full agents, keeps the rest, and says why', () => {
  const work = [{ kind: 'goal', id: 'g1', objective: 'fix it' }];
  const busy = new Set(['coder']);
  const r = validateLeaderAnswer({ workId: 'g1', template: 'build-crew', name: 'The Fixers', members: [
    { agentId: 'ghost', instrument: 'architect' }, { agentId: 'old', instrument: 'builder' }, { agentId: 'tester', instrument: 'checker' }] },
    { agents, templates: listTemplates(), work, retired: id => id === 'old', full: id => busy.has(id) });
  assert.equal(r.ok, true);
  assert.equal(r.plan.templateId, 'build-crew'); assert.equal(r.plan.name, 'The Fixers');
  assert.deepEqual(r.plan.members, [{ agentId: 'tester', instrument: 'checker' }]);
  assert.equal(r.fixes.length, 2); assert.match(r.fixes.join(' '), /ghost/); assert.match(r.fixes.join(' '), /old/);
});

test('an unknown work id is refused; pass is accepted; an unknown template falls back by work kind', () => {
  const work = [{ kind: 'dream', ids: ['dream:1'], id: 'dreams:1', objective: 'x' }];
  const ctx = { agents, templates: listTemplates(), work, retired: () => false, full: () => false };
  assert.equal(validateLeaderAnswer({ workId: 'nope', template: 'fix-it-duo' }, ctx).ok, false);
  assert.deepEqual(validateLeaderAnswer({ pass: true }, ctx), { ok: true, pass: true, fixes: [] });
  const r = validateLeaderAnswer({ workId: 'dreams:1', template: 'made-up', name: '' }, ctx);
  assert.equal(r.plan.templateId, 'fix-it-duo'); assert.match(r.plan.name, /Fix-it duo/);
});
