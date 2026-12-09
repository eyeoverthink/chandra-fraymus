/**
 * The commercial's end card, laid out as boxes before a pixel is drawn: the brand logo, the product (the brand kit's
 * picture, or the kit prop the brief names), an optional tagline and the caption band that carries the spoken call to
 * action. Each shape (16:9, 9:16, 1:1) gets its own arrangement inside a title-safe area: the product stands BESIDE
 * the logo when the free area is wide, BELOW it when it is tall — never under it. The boxes are checked for overlap
 * at the pop-in's overshoot (backOut peaks at 1.1×), and `checkEndCardFrame` draws the settled end-card frame one
 * element at a time and checks, pixel by pixel, that no two elements paint the same pixel and that each one stays
 * inside its box.
 *
 * Why (R5 audit 2026-12-07, client 4 D1): the end cards were crowded — the Tideline bottle stood under the "T" logo
 * (logo drawn at a fixed spot, product on the ground line under it) and a scene prop (the red car) ran through the
 * Vanta end card under the logo. Scene props are not drawn on an end card: only the product is, in its own box.
 */
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { loadImageCapped } from './product.js';   // r5 R5-5: size and pixel caps before decoding
import { readFileSync, existsSync } from 'node:fs';
import { FORMATS, LAYOUT, CAST, backOut } from './kit.js';
import { PROPS } from './props.js';
import { shotSvg, layoutOf, FONT } from './scene.js';
import { loadProduct, opaqueBox } from './product.js';
import { safeRect, captionBand, captionLayout, drawCaption, DEFAULT_LOOK } from './shortform.js';
import { PHOTO_FONT, studioBackdrop, drawPhotoCaption } from '../photo-look.js';

/** Title-safe margins (shares of width / height) per shape; a tall frame keeps more clear at the top for platform UI. */
export const END_CARD_SAFE = Object.freeze({ '16:9': { x: 0.05, top: 0.06 }, '9:16': { x: 0.08, top: 0.1 }, '1:1': { x: 0.06, top: 0.07 } });
/** The most a popping element grows past its box (backOut's peak, ≈ 1.0999). */
export const POP_OVERSHOOT = 1.1;
/** The caption font size per shape, as scene.js draws it. */
export const captionSize = (format, w, h) => Math.round((format === '9:16' ? 86 : format === '1:1' ? 74 : 78) * (Math.min(w, h) / 1080));

const box = (x, y, w, h) => ({ x: +x.toFixed(1), y: +y.toFixed(1), w: +w.toFixed(1), h: +h.toFixed(1) });
/** A box grown (or shrunk) by `k` about its centre. Pure. */
export const scaleBox = (b, k) => box(b.x + b.w * (1 - k) / 2, b.y + b.h * (1 - k) / 2, b.w * k, b.h * k);
/** Whether two boxes share any area (touching edges do not count). Pure. */
export const boxesOverlap = (a, b) => !!a && !!b && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (a, o, slack = 0) => a.x >= o.x - slack && a.y >= o.y - slack && a.x + a.w <= o.x + o.w + slack && a.y + a.h <= o.y + o.h + slack;
/** A rect of aspect `a` (w/h) fitted inside `mw`×`mh`. */
const fit = (a, mw, mh) => { const h = Math.min(mh, mw / a); return { w: h * a, h }; };

/**
 * Where every element of the end card goes, in pixels. Pure.
 * @param format        '16:9' | '9:16' | '1:1'
 * @param logoAspect    the logo picture's width / height, or null when there is no logo
 * @param productAspect the product picture's width / height, or null when the end card shows no product
 * @param tagline       optional text drawn above the caption band
 * @param bands         null (the default: the plain title-safe area and the scene's caption line), or the short-form
 *                      kit's safe-zone bands ({ top, bottom, right, left } px on 1080×1920, {} for the defaults 240 / 420
 *                      / 170 / 65): the safe area is then the area inside the bands and the caption band is where the
 *                      short-form karaoke captions sit (shortform.js captionBand)
 * @returns {{ format, w, h, safe, region, arrangement: 'beside'|'below'|'logo'|'product'|'none', logo, product, tagline, caption, taglineSize }}
 */
export function endCardLayout(format = '16:9', { logoAspect = 1, productAspect = null, tagline = '', bands = null } = {}) {
  const [w, h] = FORMATS[format] || FORMATS['16:9'], L = LAYOUT[format] || LAYOUT['16:9'], S = END_CARD_SAFE[format] || END_CARD_SAFE['16:9'];
  const short = Math.min(w, h);
  let safe, caption;
  if (bands) {
    const r = safeRect(w, h, bands); safe = box(r.x, r.y, r.w, r.h);
    const c = captionBand(w, h, bands); caption = box(c.x, c.y, c.w, c.h);
  } else {
    safe = box(w * S.x, h * S.top, w * (1 - 2 * S.x), h * (1 - 2 * S.top));
    // the caption band: the whole safe width (any caption group fits in it), from the cap height above the baseline to the descenders and stroke below
    const cs = captionSize(format, w, h); caption = box(safe.x, h * L.caption - cs * 0.95, safe.w, cs * 1.3);
  }
  const gapV = h * 0.045;
  let textTop = caption.y, tag = null, taglineSize = 0;
  if (String(tagline || '').trim()) {
    taglineSize = Math.round(short * 0.052);
    tag = box(safe.x, caption.y - gapV * 0.6 - taglineSize * 1.35, safe.w, taglineSize * 1.35);
    textTop = tag.y;
  }
  const region = box(safe.x, safe.y, safe.w, textTop - gapV - safe.y);
  const share = format === '16:9' ? 0.42 : 0.45, la = logoAspect > 0 ? logoAspect : null, pa = productAspect > 0 ? productAspect : null;
  let logo = null, product = null, arrangement = 'none';
  const cx = region.x + region.w / 2, cy = region.y + region.h / 2;
  if (la && pa) {
    if (region.w / region.h >= 1.15) {
      // beside: logo on the left, product on the right, both centred on the region's middle line
      arrangement = 'beside';
      const g = region.w * 0.07, ls = Math.min(short * share, region.h * 0.8, (region.w - g) * 0.48), l = fit(la, ls, ls);
      const p = fit(pa, Math.min(region.w - g - l.w, ls * 1.6), Math.min(region.h * 0.8, ls * 1.2));
      const x0 = cx - (l.w + g + p.w) / 2;
      logo = box(x0, cy - l.h / 2, l.w, l.h); product = box(x0 + l.w + g, cy - p.h / 2, p.w, p.h);
    } else {
      // below: logo on top, product under it in its own box (never under the logo's pixels)
      arrangement = 'below';
      const g = region.h * 0.07, ls = Math.min(short * share, region.w * 0.7, region.h * 0.4), l = fit(la, ls, ls);
      const p = fit(pa, region.w * 0.8, Math.min(region.h - g - l.h, ls * 1.4) * 0.92);
      const y0 = cy - (l.h + g + p.h) / 2;
      logo = box(cx - l.w / 2, y0, l.w, l.h); product = box(cx - p.w / 2, y0 + l.h + g, p.w, p.h);
    }
  } else if (la) {
    arrangement = 'logo';
    const ls = Math.min(short * share, region.h * 0.85, region.w * 0.85), l = fit(la, ls, ls);
    logo = box(cx - l.w / 2, cy - l.h / 2, l.w, l.h);
  } else if (pa) {
    arrangement = 'product';
    const p = fit(pa, region.w * 0.6, region.h * 0.85);
    product = box(cx - p.w / 2, cy - p.h / 2, p.w, p.h);
  }
  return { format, w, h, safe, region, arrangement, logo, product, tagline: tag, taglineSize, caption };
}

/**
 * Every pair of end-card elements whose boxes overlap at the pop-in's overshoot, every element outside the frame,
 * and a product drawn under the logo. Empty when the layout is clean. Pure.
 */
export function endCardOverlaps(L, { overshoot = POP_OVERSHOOT } = {}) {
  const grown = { logo: L.logo && scaleBox(L.logo, overshoot), product: L.product && scaleBox(L.product, overshoot), tagline: L.tagline && scaleBox(L.tagline, overshoot), caption: L.caption };
  const names = Object.keys(grown).filter(k => grown[k]), out = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) if (boxesOverlap(grown[names[i]], grown[names[j]])) out.push(`${names[i]} overlaps ${names[j]}`);
  const frame = box(0, 0, L.w, L.h);
  for (const n of names) if (!inside(grown[n], frame)) out.push(`${n} leaves the frame`);
  for (const n of ['logo', 'product', 'tagline']) if (L[n] && !inside(L[n], L.safe, 0.5)) out.push(`${n} leaves the title-safe area`);
  // "under the logo": the product's columns cross the logo's and it starts inside the logo's height
  if (L.logo && L.product && L.product.x < L.logo.x + L.logo.w && L.logo.x < L.product.x + L.product.w && L.product.y < L.logo.y + L.logo.h) out.push('the product is under the logo');
  return out;
}

/** A cast member's rough box (body plus raised arms), from scene.js layoutOf. Pure. */
export function castBox(c) {
  const half = ((CAST[c.who]?.rx || 80) + 72) * c.scale;
  return box(c.x - half, c.top - 70 * c.scale, half * 2, c.y - c.top + 70 * c.scale + 12);
}

/**
 * The end-card shot as the scene draws it: no scene props (cars, bikes, hearts — the product is drawn in its own box,
 * not as a prop on the ground), no label, and only the cast members whose boxes clear the logo, product and tagline.
 * @returns {{ shot, droppedProps: string[], droppedCast: string[] }}  Pure.
 */
export function endCardShot(shot, format, L) {
  const s = { ...shot, props: [], label: '' };
  const keepOut = [L.logo, L.product, L.tagline].filter(Boolean).map(b => scaleBox(b, POP_OVERSHOOT));
  const placed = layoutOf(s, format).cast, cast = (shot.cast || []).slice(0, 3), keep = [], dropped = [];
  placed.forEach((c, i) => (keepOut.some(b => boxesOverlap(castBox(c), b)) ? dropped : keep).push(i));
  s.cast = keep.map(i => cast[i]);
  return { shot: s, droppedProps: (shot.props || []).slice(), droppedCast: dropped.map(i => cast[i].who) };
}

/** A kit prop drawn large and cropped, to stand in the product box when the brand kit has no product picture. */
export async function propPicture(name, { size = 640 } = {}) {
  const p = PROPS[name]; if (!p) throw new Error(`no prop named ${name}`);
  const half = size / 2, svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size * 2}" height="${size * 2}" viewBox="${-half} ${-half} ${size} ${size}">${p.draw(0.4)}</svg>`;
  const img = await loadImage(Buffer.from(svg)), cv = createCanvas(size * 2, size * 2), g = cv.getContext('2d'); g.drawImage(img, 0, 0);
  const b = opaqueBox(g.getImageData(0, 0, size * 2, size * 2).data, size * 2, size * 2) || { x: 0, y: 0, w: size * 2, h: size * 2 };
  const out = createCanvas(b.w, b.h); out.getContext('2d').drawImage(cv, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
  return { canvas: out, width: b.w, height: b.h, method: `the kit prop "${name}" (the brief names it)` };
}

/**
 * The pictures an end card needs: the logo (an Image), the product (the brand kit's picture with its plain background
 * removed, else the prop the script marked as the product). `cache`: reuse what another shape already loaded.
 */
export async function endCardAssets(shot, brand, cache = {}) {
  if (cache.logo === undefined) cache.logo = shot?.logo && brand?.logo && existsSync(brand.logo) ? await loadImageCapped(brand.logo) : null;
  if (cache.product === undefined) {
    cache.product = null;
    if (shot?.product && brand?.product && existsSync(brand.product)) cache.product = await loadProduct(brand.product);
    else if (shot?.productProp && PROPS[shot.productProp]) cache.product = await propPicture(shot.productProp);
  }
  return cache;
}

const popAt = (t, from) => (t < from ? 0 : Math.max(0, backOut((t - from) / 0.45)));
const drawIn = (ctx, img, b, k) => { if (k <= 0.01 || !b) return; const s = scaleBox(b, k); ctx.drawImage(img.canvas || img, s.x, s.y, s.w, s.h); };

/**
 * Draw the end card's own elements over a frame at `t` seconds into the end card (the logo pops at 0.1 s, the product
 * at 0.18 s, the tagline at 0.3 s). `only`: draw just these elements (the pixel check draws them one at a time).
 * `pump`: seconds since a short-form 'card' beat (null: none) — the logo and product dip to 80 % and spring back
 * (peaking at 1.02×, inside the POP_OVERSHOOT the layout already allows), a new beat without leaving their boxes.
 */
export const cardPump = age => (age == null || age < 0 || age >= 0.6 ? 1 : 0.8 + 0.2 * Math.max(0, backOut(age / 0.45)));
export function drawEndCard(ctx, L, assets, t, { only = null, tagline = '', pump = null, style = 'flat' } = {}) {
  const want = n => !only || only.includes(n), m = cardPump(pump);
  if (want('logo') && assets.logo && L.logo) drawIn(ctx, assets.logo, L.logo, popAt(t, 0.1) * m);
  if (want('product') && assets.product && L.product) drawIn(ctx, assets.product, L.product, popAt(t, 0.18) * m);
  if (want('tagline') && L.tagline && String(tagline).trim()) {
    const k = Math.min(1, popAt(t, 0.3)); if (k <= 0.01) return;
    // the photo look (R9): a plain medium-weight sans in charcoal on the lit studio backdrop, no outline stroke
    const photo = style === 'photo', face = photo ? `600 %spx ${PHOTO_FONT}` : `900 %spx ${FONT}`;
    let size = L.taglineSize; ctx.font = face.replace('%s', size);
    const text = String(tagline).trim().slice(0, 60), maxW = L.tagline.w * 0.96;
    while (size > 12 && ctx.measureText(text).width > maxW) { size -= 2; ctx.font = face.replace('%s', size); }
    ctx.save(); ctx.globalAlpha = k; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const x = L.tagline.x + L.tagline.w / 2, y = L.tagline.y + L.tagline.h / 2;
    if (photo) { ctx.fillStyle = '#16181d'; ctx.fillText(text, x, y); }
    else { ctx.lineWidth = size * 0.2; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0b0b1a'; ctx.strokeText(text, x, y); ctx.fillStyle = '#ffffff'; ctx.fillText(text, x, y); }
    ctx.restore();
  }
}

/** The layout of a shot's end card from its pictures. Pure given the assets. */
export function layoutFor(format, assets, { tagline = '', bands = null } = {}) {
  return endCardLayout(format, { logoAspect: assets.logo ? assets.logo.width / assets.logo.height : null, productAspect: assets.product ? assets.product.width / assets.product.height : null, tagline, bands });
}

const diffMask = (a, b, n, th = 24) => { const m = new Uint8Array(n); for (let p = 0, i = 0; p < n; p++, i += 4) if (Math.abs(a[i] - b[i]) > th || Math.abs(a[i + 1] - b[i + 1]) > th || Math.abs(a[i + 2] - b[i + 2]) > th) m[p] = 1; return m; };
const maskBox = (m, w, h) => { let x0 = w, y0 = h, x1 = -1, y1 = -1, n = 0; for (let p = 0; p < m.length; p++) if (m[p]) { n++; const x = p % w, y = (p - x) / w; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return n ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, pixels: n } : null; };

/**
 * Draw the settled end-card frame (`t` seconds in, past every pop) one element at a time over the bare background and
 * check the pixels: no two elements (logo, product, tagline, caption, the kept cast) paint the same pixel, and
 * the logo, product and tagline each stay inside their layout box. Also returns the whole frame as a PNG.
 * @param shot     the end-card shot (as the script has it; it is filtered here like the renderer filters it)
 * @param caption  the words on screen at that moment ({ words, hot }) or null
 * @param shortform null (the plain end card, captions drawn by the scene), or the short-form kit's { bands, look }: the
 *                  layout keeps inside those bands and the caption is drawn as the short-form karaoke caption draws it
 * @param photo    true: the photo look's end card (R9): the studio backdrop, the photo caption and tagline, no cast
 * @returns {{ ok, problems: string[], layout, layoutOverlaps: string[], pixels: {[name]: {pixels, box}}, shared: {[pair]: n}, png? }}
 */
export async function checkEndCardFrame({ shot, format = '16:9', assets, caption = null, tagline = '', t = 1.4, dur = 3, png = false, layout = null, shortform = null, photo = false }) {
  // `layout`: check a given layout instead of the computed one (a test that the check catches a bad one)
  const bands = shortform ? (shortform.bands || {}) : null;
  const L = layout || layoutFor(format, assets, { tagline, bands }), { w, h } = L, n = w * h;
  const es = endCardShot(shot, format, L), bare = { ...es.shot, cast: [] };
  const raster = async svg => { const c = createCanvas(w, h), g = c.getContext('2d'); g.drawImage(await loadImage(Buffer.from(svg)), 0, 0, w, h); return { c, g }; };
  const style = photo ? 'photo' : 'flat';
  const base = photo ? (() => { const c = studioBackdrop(w, h, { setting: shot?.setting || 'room' }); return { c, g: c.getContext('2d') }; })() : await raster(shotSvg(bare, t, { format, dur }));
  const baseData = base.g.getImageData(0, 0, w, h).data;
  const masks = {};
  const withOverlay = names => { const c = createCanvas(w, h), g = c.getContext('2d'); g.drawImage(base.c, 0, 0); drawEndCard(g, L, assets, t, { only: names, tagline, style }); return g.getImageData(0, 0, w, h).data; };
  // the short-form caption, drawn by the short-form kit over a frame (the scene draws none in that style)
  const sfCaption = g => { const CL = captionLayout(g, caption.words, { w, h, safe: safeRect(w, h, bands), look: shortform.look || DEFAULT_LOOK }); drawCaption(g, CL, caption.words, Math.max(0, Math.min(caption.words.length - 1, caption.hot ?? caption.words.length - 1))); };
  if (L.logo && assets.logo) masks.logo = diffMask(baseData, withOverlay(['logo']), n);
  if (L.product && assets.product) masks.product = diffMask(baseData, withOverlay(['product']), n);
  if (L.tagline && String(tagline).trim()) masks.tagline = diffMask(baseData, withOverlay(['tagline']), n);
  if (caption?.words?.length && photo && !shortform) { const c = createCanvas(w, h), g = c.getContext('2d'); g.drawImage(base.c, 0, 0); drawPhotoCaption(g, caption.words, caption.hot, { format, w, h }); masks.caption = diffMask(baseData, g.getImageData(0, 0, w, h).data, n); }
  else if (caption?.words?.length && shortform) { const c = createCanvas(w, h), g = c.getContext('2d'); g.drawImage(base.c, 0, 0); sfCaption(g); masks.caption = diffMask(baseData, g.getImageData(0, 0, w, h).data, n); }
  else if (caption?.words?.length) masks.caption = diffMask(baseData, (await raster(shotSvg(bare, t, { format, dur, caption }))).g.getImageData(0, 0, w, h).data, n);
  if (es.shot.cast.length && !photo) masks.cast = diffMask(baseData, (await raster(shotSvg(es.shot, t, { format, dur }))).g.getImageData(0, 0, w, h).data, n);
  const names = Object.keys(masks), shared = {}, problems = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    let k = 0; const a = masks[names[i]], b = masks[names[j]]; for (let p = 0; p < n; p++) if (a[p] && b[p]) k++;
    shared[`${names[i]} × ${names[j]}`] = k;
    if (k > 0) problems.push(`${names[i]} and ${names[j]} share ${k} pixels`);
  }
  const pixels = {};
  for (const nm of names) { const b = maskBox(masks[nm], w, h); pixels[nm] = b; if (!b) problems.push(`${nm} drew nothing`); }
  for (const nm of ['logo', 'product', 'tagline']) if (pixels[nm] && L[nm] && !inside(pixels[nm], L[nm], 2)) problems.push(`${nm} drew outside its box`);
  const layoutOverlaps = endCardOverlaps(L);
  problems.push(...layoutOverlaps.map(x => `layout: ${x}`));
  let image = null;
  if (png) {
    const full = photo ? (() => { const c = createCanvas(w, h), g = c.getContext('2d'); g.drawImage(base.c, 0, 0); return { c, g }; })() : await raster(shotSvg(es.shot, t, { format, dur, caption: shortform ? null : caption }));
    drawEndCard(full.g, L, assets, t, { tagline, style });
    if (shortform && caption?.words?.length) sfCaption(full.g);
    else if (photo && caption?.words?.length) drawPhotoCaption(full.g, caption.words, caption.hot, { format, w, h });
    image = full.c.toBuffer('image/png');
  }
  return { ok: problems.length === 0, problems, layout: L, layoutOverlaps, droppedProps: es.droppedProps, droppedCast: es.droppedCast, pixels, shared, ...(image ? { png: image } : {}) };
}
