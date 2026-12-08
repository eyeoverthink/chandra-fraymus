import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CREATIVE_SEED_PAIRS, creativeSeedFrames, mergeCreativeSeeds, frameText,
} from '../server/fleet/creative-route-seeds.js';
import { match, grounded } from '../server/fleet/owned-routes.js';

test('creative seed pairs induce two unit-proved frames (world map + map.find_place)', () => {
  assert.equal(CREATIVE_SEED_PAIRS.length, 2);
  const frames = creativeSeedFrames();
  assert.equal(frames.length, 2);
  const texts = frames.map(f => frameText(f)).sort();
  assert.deepEqual(texts, ['build a 3d map of {x}', 'where exactly is {x}'].sort());
  for (const f of frames) {
    assert.equal(f.evidence, 'unit_proved');
    assert.equal(f.seeded, true);
    assert.ok(f.routeKey.startsWith('frame|'));
  }
});

test('seed frames route new wording without inventing values', () => {
  const frames = creativeSeedFrames();
  const world = frames.find(f => f.tool === 'world.create');
  const map = frames.find(f => f.tool === 'map.find_place');
  const w = match(world, 'Build a 3D map of Lombard Street in San Francisco');
  assert.deepEqual(w, {
    tool: 'world.create',
    args: { request: 'a 3d map of Lombard Street in San Francisco' },
    slot: 'Lombard Street in San Francisco',
  });
  assert.ok(grounded(w.args, 'Build a 3D map of Lombard Street in San Francisco'));
  assert.equal(match(world, 'build a 3d model of a teapot'), null);

  const m = match(map, 'where exactly is 58 Market Street');
  assert.equal(m.tool, 'map.find_place');
  assert.equal(m.args.name, '58 Market Street');
  assert.equal(m.args.radiusKm, 1);
  assert.ok(grounded(m.args, 'where exactly is 58 Market Street'));
});

test('mergeCreativeSeeds does not overwrite a live-learned frame with the same key', () => {
  const seeds = creativeSeedFrames();
  const live = seeds.map(s => ({ ...s, seeded: false, evidence: 'learned', support: 5 }));
  const kept = mergeCreativeSeeds(live, seeds);
  assert.equal(kept.added.length, 0);
  assert.equal(kept.frames.length, live.length);
  assert.ok(kept.frames.every(f => f.evidence === 'learned'));

  const boot = mergeCreativeSeeds([], seeds);
  assert.equal(boot.added.length, seeds.length);
  assert.equal(boot.frames.length, seeds.length);
});

test('seed why-text markers stay distinct from live support claims', () => {
  const [world] = creativeSeedFrames().filter(f => f.tool === 'world.create');
  assert.equal(world.evidence, 'unit_proved');
  assert.ok(world.seeded);
  // routeFor templates this as "unit-proved seed …; not live-learned" — guard the fields it reads
  assert.ok(world.seedId);
  assert.notEqual(world.evidence, 'learned');
});
