/**
 * The brand kit's product picture, made ready to stand in a flat shot: a PNG that already has transparency is used
 * as it is; a picture on a plain background (a pack shot on white, a phone photo on a table-top colour) has that
 * background removed on the CPU — the colour of the border is measured, then every pixel connected to the border
 * that is close to that colour is made transparent (a flood fill, so a white label inside a white product survives),
 * the edge feathered by one pixel, and the picture cropped to what is left.
 *
 * Why (R4 audit 2026-12-07, client 4 D1): the product never appeared — the brand kit took a logo only.
 * Limits: a busy background (a street, a room) is not removed; the result says so (`method`) and the picture is
 * drawn with its background rather than cut badly.
 */
import { readFileSync } from 'node:fs';
import { createCanvas, loadImage } from '@napi-rs/canvas';

/**
 * Remove a plain background in place. `data` is RGBA (Uint8ClampedArray), `w`×`h`. Pure apart from mutating `data`.
 * @returns {{ removed: number, share: number, background: [r,g,b], spread: number, plain: boolean }}
 */
export function removeBackground(data, w, h, { tolerance = 42, maxSpread = 60 } = {}) {
  // the border's colour: the median of the outermost ring, and how much it varies (a busy border is not "plain")
  const ring = [];
  for (let x = 0; x < w; x++) ring.push((0 * w + x) * 4, ((h - 1) * w + x) * 4);
  for (let y = 1; y < h - 1; y++) ring.push((y * w) * 4, (y * w + w - 1) * 4);
  const med = c => { const v = ring.map(i => data[i + c]).sort((a, b) => a - b); return v[v.length >> 1]; };
  const bg = [med(0), med(1), med(2)];
  const dist = i => Math.hypot(data[i] - bg[0], data[i + 1] - bg[1], data[i + 2] - bg[2]);
  const ds = ring.map(dist).sort((a, b) => a - b), spread = ds[Math.floor(ds.length * 0.9)];
  if (spread > maxSpread) return { removed: 0, share: 0, background: bg, spread: +spread.toFixed(1), plain: false };
  const seen = new Uint8Array(w * h), stack = [];
  for (const i of ring) { const p = i >> 2; if (!seen[p] && dist(i) <= tolerance) { seen[p] = 1; stack.push(p); } }
  let removed = 0;
  while (stack.length) {
    const p = stack.pop(); data[p * 4 + 3] = 0; removed++;
    const x = p % w, y = (p - x) / w;
    for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) {
      if (q < 0 || seen[q]) continue;
      if (dist(q * 4) <= tolerance) { seen[q] = 1; stack.push(q); }
    }
  }
  // feather: a kept pixel touching a removed one is half transparent (no hard white fringe)
  for (let p = 0; p < w * h; p++) {
    if (data[p * 4 + 3] === 0) continue;
    const x = p % w, y = (p - x) / w;
    if ((x > 0 && data[(p - 1) * 4 + 3] === 0) || (x < w - 1 && data[(p + 1) * 4 + 3] === 0) || (y > 0 && data[(p - w) * 4 + 3] === 0) || (y < h - 1 && data[(p + w) * 4 + 3] === 0)) data[p * 4 + 3] = Math.min(data[p * 4 + 3], 140);
  }
  return { removed, share: +(removed / (w * h)).toFixed(4), background: bg, spread: +spread.toFixed(1), plain: true };
}

/** The bounding box of pixels with alpha above `min`, or null when nothing is left. Pure. */
export function opaqueBox(data, w, h, min = 8) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] > min) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/**
 * The product picture as a canvas ready to draw, its background gone when it had a plain one.
 * @returns {{ canvas, width, height, method, transparentShare }}
 */
export async function loadProduct(path, { maxSide = 900 } = {}) {
  const img = await loadImage(readFileSync(path));
  const k = Math.min(1, maxSide / Math.max(img.width, img.height)), w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
  const cv = createCanvas(w, h), g = cv.getContext('2d'); g.drawImage(img, 0, 0, w, h);
  const id = g.getImageData(0, 0, w, h), d = id.data;
  let clear = 0; for (let i = 3; i < d.length; i += 4) if (d[i] < 250) clear++;
  let method;
  if (clear / (w * h) >= 0.02) method = 'its own transparency';
  else {
    const r = removeBackground(d, w, h);
    method = r.plain ? `plain background removed on the CPU (rgb ${r.background.join(',')}, ${Math.round(r.share * 100)} % of the picture)` : `background kept: the border is not one plain colour (spread ${r.spread})`;
    g.putImageData(id, 0, 0);
  }
  const box = opaqueBox(g.getImageData(0, 0, w, h).data, w, h) || { x: 0, y: 0, w, h };
  const out = createCanvas(box.w, box.h); out.getContext('2d').drawImage(cv, box.x, box.y, box.w, box.h, 0, 0, box.w, box.h);
  const od = out.getContext('2d').getImageData(0, 0, box.w, box.h).data; let t = 0; for (let i = 3; i < od.length; i += 4) if (od[i] < 128) t++;
  return { canvas: out, width: box.w, height: box.h, method, transparentShare: +(t / (box.w * box.h)).toFixed(3) };
}

/**
 * Where the product stands in a frame: on the ground line, centred (the cast of a product shot stands to its sides),
 * `share` of the short side tall, popping in like the logo. On the end card it stands beside the logo's lower edge.
 */
export function productBox(format, w, h, t, { ground, endCard = false } = {}) {
  const short = Math.min(w, h), size = short * (endCard ? 0.26 : 0.36);
  const x = t < 0.15 ? 0 : Math.min(1, (t - 0.15) / 0.45), c = x - 1, k = Math.max(0, 1 + c * c * (2.7 * c + 1.7));
  return { cx: w / 2, bottom: h * ground, size: size * k };
}
