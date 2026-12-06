import test from 'node:test';
import assert from 'node:assert/strict';
import { firstFullView, boxAgrees } from '../server/media/take-render.js';

const at = (t, box) => ({ t, box });

test('the film starts at the first moment the character is fully in view', () => {
  // walking in from behind something: small, then cut off at the left edge, then whole
  const line = [at(0, null), at(0.5, { x: 0.4, y: 0.6, w: 0.02, h: 0.09 }), at(1, { x: 0, y: 0.5, w: 0.03, h: 0.22 }),
    at(1.5, { x: 0.3, y: 0.5, w: 0.05, h: 0.21 }), at(2, { x: 0.32, y: 0.5, w: 0.05, h: 0.24 })];
  assert.equal(firstFullView(line).t, 1.5);        // 0.21 ≥ 0.8 × 0.24, inside the frame; 1 s was cut off at the edge
  assert.equal(firstFullView([at(0, null), at(1, null)]), null);
});

test('a take agrees with the page only when the character is where the page draws them', () => {
  const page = new Array(160 * 90).fill(200), take = new Array(160 * 90).fill(200);
  const box = { x: 0.5, y: 0.5, w: 0.1, h: 0.2 };
  for (let y = 45; y < 63; y++) for (let x = 80; x < 96; x++) { page[y * 160 + x] = 60; take[y * 160 + x] = 62; }
  assert.equal(boxAgrees(page, take, box).ok, true);
  // the take rendered before walkers were timed by it: she stood elsewhere, the box shows background there
  const old = new Array(160 * 90).fill(200);
  const r = boxAgrees(page, old, box);
  assert.equal(r.ok, false);
  assert.ok(r.diff > 50);
});
