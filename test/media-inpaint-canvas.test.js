// Inpaint canvas pure helpers (client/src/panels/media/inpaintCanvas.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStrokeHistory, strokeToSegments, fitScale, maskBlobSize, splitClip, toImageCoords } from '../client/src/panels/media/inpaintCanvas.js';

test('stroke history: undo and redo walk back and forth, a new stroke clears redo', () => {
  const h = createStrokeHistory();
  assert.equal(h.canUndo(), false);
  h.push({ id: 1 }); h.push({ id: 2 }); h.push({ id: 3 });
  assert.deepEqual(h.strokes().map(s => s.id), [1, 2, 3]);
  h.undo(); h.undo();
  assert.deepEqual(h.strokes().map(s => s.id), [1]);
  assert.equal(h.canRedo(), true);
  h.redo();
  assert.deepEqual(h.strokes().map(s => s.id), [1, 2]);
  h.push({ id: 4 });
  assert.equal(h.canRedo(), false);
  assert.deepEqual(h.strokes().map(s => s.id), [1, 2, 4]);
  h.clear();
  assert.deepEqual(h.strokes(), []);
  assert.equal(h.canUndo(), true);   // clearing is itself undoable
  h.undo();
  assert.deepEqual(h.strokes().map(s => s.id), [1, 2, 4]);
});

test('strokeToSegments joins points into segments; a single point is a dot', () => {
  assert.deepEqual(strokeToSegments([{ x: 0, y: 0 }, { x: 3, y: 4 }, { x: 6, y: 8 }]), [[0, 0, 3, 4], [3, 4, 6, 8]]);
  assert.deepEqual(strokeToSegments([{ x: 5, y: 5 }]), [[5, 5, 5, 5]]);
  assert.deepEqual(strokeToSegments([]), []);
});

test('fitScale letterboxes the picture into the box', () => {
  assert.equal(fitScale(2000, 1000, 1000, 1000), 0.5);
  assert.equal(fitScale(500, 1000, 1000, 800), 0.8);
  assert.equal(fitScale(100, 100, 1000, 1000), 1);   // never enlarged
});

test('maskBlobSize keeps the shape and caps the long side', () => {
  assert.deepEqual(maskBlobSize(4000, 3000), { w: 2048, h: 1536 });
  assert.deepEqual(maskBlobSize(1000, 3000), { w: 683, h: 2048 });
  assert.deepEqual(maskBlobSize(800, 600), { w: 800, h: 600 });
});

test('splitClip turns a pointer x into a 0..1 split, clamped', () => {
  assert.equal(splitClip(50, 200), 0.25);
  assert.equal(splitClip(-10, 200), 0);
  assert.equal(splitClip(500, 200), 1);
  assert.equal(splitClip(10, 0), 0.5);
});

test('toImageCoords maps a pointer on the shown canvas to picture pixels', () => {
  assert.deepEqual(toImageCoords({ clientX: 150, clientY: 60 }, { left: 100, top: 10, width: 500, height: 250 }, 1000, 500), { x: 100, y: 100 });
});
