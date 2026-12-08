/**
 * Unit-proved creative frames for owned-routes bootstrap.
 *
 * These are NOT live crystallizations and NOT fake run history. Each frame is built
 * with the same induce() used in production, from example pairs already covered by
 * test/owned-routes.test.js (world.create map wording; map.find_place address wording).
 * Matching / grounding is what the tests prove — evidence tier: unit_proved.
 *
 * Live examples still win: relearn merges these only when a frame key is not already
 * learned from route_examples. Crystallizer is unchanged (still reason→skill only).
 */
import { induce, frameKey, frameText, match, slotShape } from './owned-routes.js';

const ex = (task, tool, args) => ({ task, tool, args });

/** Example pairs whose induce()+match() behaviour is asserted in unit tests. */
export const CREATIVE_SEED_PAIRS = [
  {
    id: 'world-3d-map',
    evidence: 'unit_proved',
    note: 'build a 3d map of {x} → world.create (owned-routes.test.js)',
    a: ex('build a 3d map of downtown Seattle', 'world.create', { request: 'a 3d map of downtown Seattle' }),
    b: ex('build a 3d map of Union Square, San Francisco', 'world.create', { request: 'a 3d map of Union Square, San Francisco' }),
  },
  {
    id: 'map-find-place',
    evidence: 'unit_proved',
    note: 'where exactly is {x} → map.find_place (owned-routes.test.js)',
    a: ex('where exactly is 100 Grand Ave', 'map.find_place', { name: '100 Grand Ave', radiusKm: 1 }),
    b: ex('where exactly is 1 Broadway', 'map.find_place', { name: '1 Broadway', radiusKm: 1 }),
  },
];

/** Frames induced from the seed pairs; null entries dropped. */
export function creativeSeedFrames() {
  const out = [];
  for (const pair of CREATIVE_SEED_PAIRS) {
    const f = induce(pair.a, pair.b);
    if (!f) continue;
    const key = frameKey(f);
    const slots = [match(f, pair.a.task)?.slot, match(f, pair.b.task)?.slot].filter(Boolean);
    out.push({
      ...f,
      key,
      support: 2,
      slots,
      shape: slotShape(slots),
      runs: [`seed:${pair.id}:a`, `seed:${pair.id}:b`],
      routeKey: `frame|${key}`,
      seeded: true,
      evidence: pair.evidence,
      seedId: pair.id,
      seedNote: pair.note,
    });
  }
  return out;
}

/** Merge unit-proved seeds under live frames (live keys win). */
export function mergeCreativeSeeds(learnedFrames, seeds = creativeSeedFrames()) {
  const have = new Set((learnedFrames || []).map(f => f.key));
  const added = [];
  for (const s of seeds) {
    if (have.has(s.key)) continue;
    have.add(s.key);
    added.push(s);
  }
  return { frames: [...(learnedFrames || []), ...added], added };
}

export { frameText };
