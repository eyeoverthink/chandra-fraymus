// Timeline tab pure helpers (client/src/panels/media/timeline.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { moveItem, clipLength, totalLength, formatTime, cardWidth, activeJobIds } from '../client/src/panels/media/timeline.js';

test('moveItem moves forward and back without touching the input', () => {
  const list = ['a', 'b', 'c', 'd'];
  assert.deepEqual(moveItem(list, 0, 2), ['b', 'c', 'a', 'd']);
  assert.deepEqual(moveItem(list, 3, 1), ['a', 'd', 'b', 'c']);
  assert.deepEqual(moveItem(list, 1, 1), list);
  assert.deepEqual(list, ['a', 'b', 'c', 'd']);
});

test('clipLength: duration wins, then the trim window, then the spec length or the known source length', () => {
  assert.equal(clipLength({ duration: 5, trimIn: 0, trimOut: 2 }), 5);
  assert.equal(clipLength({ duration: null, trimIn: 1, trimOut: 3 }), 2);
  assert.equal(clipLength({ duration: null, trimIn: 0, trimOut: null, spec: { seconds: 4 } }), 4);
  assert.equal(clipLength({ duration: null, trimIn: 1, trimOut: null, sourceSeconds: 6 }), 5);
  assert.equal(clipLength({ duration: null, trimIn: 0, trimOut: null }), 4);   // unknown: the default generation length
});

test('totalLength mixes file clips and generation specs', () => {
  assert.equal(totalLength([{ duration: 2 }, { trimIn: 0, trimOut: 1.5 }, { spec: { seconds: 3 }, trimIn: 0 }]), 6.5);
  assert.equal(totalLength([]), 0);
});

test('formatTime shows m:ss', () => {
  assert.equal(formatTime(83), '1:23');
  assert.equal(formatTime(5.4), '0:05');
  assert.equal(formatTime(0), '0:00');
});

test('cardWidth is proportional with a minimum', () => {
  assert.equal(cardWidth(5, 10, 90, 1000), 500);
  assert.equal(cardWidth(0.2, 10, 90, 1000), 90);
  assert.equal(cardWidth(5, 0, 90, 1000), 90);
});

test('activeJobIds lists the jobs still queued or running', () => {
  assert.deepEqual(activeJobIds([
    { jobId: 'mj_1', status: { state: 'running' } },
    { jobId: 'mj_2', status: { state: 'ready' } },
    { jobId: 'mj_3', status: { state: 'queued' } },
    { jobId: null, status: { state: 'needs-generate' } },
  ]), ['mj_1', 'mj_3']);
});
