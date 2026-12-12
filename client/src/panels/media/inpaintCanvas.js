// Pure helpers for the inpaint canvas (unit-tested in test/media-inpaint-canvas.test.js).

/** Mask strokes with undo/redo. "Clear" is a step too, so it can be undone. */
export function createStrokeHistory() {
  let done = [];      // snapshots of the stroke list; the last is current
  let undone = [];
  const current = () => (done.length ? done[done.length - 1] : []);
  return {
    push(stroke) { done.push([...current(), stroke]); undone = []; },
    clear() { if (current().length) { done.push([]); undone = []; } },
    undo() { if (done.length) undone.push(done.pop()); },
    redo() { if (undone.length) done.push(undone.pop()); },
    strokes: () => current(),
    canUndo: () => done.length > 0,
    canRedo: () => undone.length > 0,
  };
}

/** [x1, y1, x2, y2] segments along a stroke's points; one point draws a dot. */
export function strokeToSegments(points) {
  if (!points.length) return [];
  if (points.length === 1) return [[points[0].x, points[0].y, points[0].x, points[0].y]];
  const out = [];
  for (let i = 1; i < points.length; i++) out.push([points[i - 1].x, points[i - 1].y, points[i].x, points[i].y]);
  return out;
}

/** The scale that fits a picture in a box without enlarging it. */
export function fitScale(imgW, imgH, boxW, boxH) {
  return Math.min(1, boxW / imgW, boxH / imgH);
}

/** The size the mask is sent at: the picture's shape, long side at most maxSide. */
export function maskBlobSize(imgW, imgH, maxSide = 2048) {
  const s = Math.min(1, maxSide / Math.max(imgW, imgH));
  return { w: Math.round(imgW * s), h: Math.round(imgH * s) };
}

/** Before/after split (0..1) from a pointer x across a width. */
export function splitClip(x, width) {
  if (!(width > 0)) return 0.5;
  return Math.max(0, Math.min(1, x / width));
}

/** A pointer event on the shown canvas → picture pixel coordinates. */
export function toImageCoords(ev, rect, imgW, imgH) {
  return { x: Math.round(((ev.clientX - rect.left) / rect.width) * imgW), y: Math.round(((ev.clientY - rect.top) / rect.height) * imgH) };
}
