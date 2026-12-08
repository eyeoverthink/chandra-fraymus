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
import { readFileSync, statSync } from 'node:fs';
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

// Red-team r5 R5-5 (2026-12-07): the picture was decoded at full size before scaling, with no pixel cap, so a
// decompression-bomb PNG (a few KB on disk, 50 000 × 50 000 pixels) exhausted memory. The file size and the pixel count
// from the header are checked first; a format whose size cannot be read from its header is refused.
export const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 25_000_000;

/** { format, width, height } read from a PNG, JPEG, GIF, WebP or BMP header, or null. Pure. */
export function imageHeaderSize(b) {
  if (!Buffer.isBuffer(b) || b.length < 26) return null;
  if (b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR') return { format: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.toString('latin1', 0, 4) === 'GIF8') return { format: 'gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.toString('latin1', 0, 2) === 'BM') return { format: 'bmp', width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) };
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' && b.length >= 30) {
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { format: 'webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === 'VP8L') { const v = b.readUInt32LE(21); return { format: 'webp', width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff) }; }
    if (kind === 'VP8 ') return { format: 'webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    // walk the JPEG segments to the first start-of-frame marker (SOF0..SOF15 except DHT/JPG/DAC)
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { format: 'jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      if (len < 2) return null;
      i += 2 + len;
    }
    return null;
  }
  return null;
}

/** loadImage, but only after the file size and the header's pixel count are under the caps. Throws otherwise. */
export async function loadImageCapped(path, { maxBytes = MAX_IMAGE_BYTES, maxPixels = MAX_IMAGE_PIXELS } = {}) {
  const size = statSync(path).size;
  if (size > maxBytes) throw new Error(`image refused: ${size} bytes is over the ${maxBytes}-byte cap`);
  const buf = readFileSync(path);
  const dim = imageHeaderSize(buf);
  if (!dim || !dim.width || !dim.height) throw new Error('image refused: not a PNG, JPEG, GIF, WebP or BMP whose size can be read from its header');
  if (dim.width * dim.height > maxPixels) throw new Error(`image refused: ${dim.width}×${dim.height} is over the ${maxPixels}-pixel cap`);
  const img = await loadImage(buf);
  if (img.width * img.height > maxPixels) throw new Error(`image refused: decoded ${img.width}×${img.height} is over the pixel cap`);
  return img;
}

/**
 * The product picture as a canvas ready to draw, its background gone when it had a plain one.
 * @returns {{ canvas, width, height, method, transparentShare }}
 */
export async function loadProduct(path, { maxSide = 900 } = {}) {
  const img = await loadImageCapped(path);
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
