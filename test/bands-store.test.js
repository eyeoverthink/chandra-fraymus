// Bands (2026-12-06), Task 1: the store — entities, components, seed data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { ensureBandSchema, listInstruments, listTemplates, createBand, getBand, bandsOfAgent, removeMember,
  addChemistry, chemistryOf } from '../server/bands/store.js';

ensureBandSchema();

test('seeds 7 instruments and 4 active templates', () => {
  assert.deepEqual(listInstruments().map(i => i.id).sort(), ['architect', 'builder', 'checker', 'narrator', 'producer', 'researcher', 'writer']);
  const t = listTemplates({ status: 'active' });
  assert.deepEqual(t.map(x => x.id).sort(), ['build-crew', 'fix-it-duo', 'investigation-trio', 'studio-band']);
  const fix = t.find(x => x.id === 'fix-it-duo');
  assert.deepEqual(fix.instruments, ['builder', 'checker']); assert.equal(fix.rounds, 2);
  assert.deepEqual(t.find(x => x.id === 'investigation-trio').instruments, ['researcher', 'checker', 'writer']);
});

test('a band with all instruments filled is ready, otherwise forming', () => {
  const full = createBand({ name: 'Full', templateId: 'fix-it-duo', formedBy: 'test', members: [{ agentId: 'a1', instrument: 'builder' }, { agentId: 'a2', instrument: 'checker' }] });
  assert.equal(full.status, 'ready');
  const half = createBand({ name: 'Half', templateId: 'fix-it-duo', formedBy: 'test', members: [{ agentId: 'a3', instrument: 'builder' }] });
  assert.equal(half.status, 'forming');
  assert.equal(getBand(full.id).members.length, 2);
});

test("an agent's active memberships are counted", () => {
  for (let i = 0; i < 3; i++) createBand({ name: `B${i}`, templateId: 'fix-it-duo', formedBy: 'test', members: [{ agentId: 'busy', instrument: 'builder' }, { agentId: `p${i}`, instrument: 'checker' }] });
  assert.equal(bandsOfAgent('busy'), 3);
});

test('removing a member below 2 breaks the band up with a reason', () => {
  const b = createBand({ name: 'Pair', templateId: 'fix-it-duo', formedBy: 'test', members: [{ agentId: 'x1', instrument: 'builder' }, { agentId: 'x2', instrument: 'checker' }] });
  removeMember(b.id, 'x2');
  const after = getBand(b.id);
  assert.equal(after.status, 'broken_up'); assert.match(after.break_reason, /too few members/);
  assert.equal(bandsOfAgent('x1'), 0, 'a broken-up band holds no one');
});

test('chemistry is per unordered pair and keeps a running mean', () => {
  addChemistry(['ca', 'cb', 'cc'], 0.2);
  addChemistry(['cb', 'ca'], -0.1);
  assert.deepEqual(chemistryOf('ca', 'cb'), { gigs: 2, meanLift: 0.05 });
  assert.deepEqual(chemistryOf('cb', 'ca'), { gigs: 2, meanLift: 0.05 });
  assert.deepEqual(chemistryOf('ca', 'cc'), { gigs: 1, meanLift: 0.2 });
  assert.deepEqual(chemistryOf('zz', 'yy'), { gigs: 0, meanLift: null });
});
