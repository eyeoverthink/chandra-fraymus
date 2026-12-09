// Generated photography for site starters (round 9, 2026-12-08). Opt-in: brief.siteImages = 'generated' (or
// briefToSpec({ siteImages: 'generated' })).
//
// Why: five audit rounds scored websites 5–6 with D1 (deliverable look) capped by hand-drawn SVG scenes next to the
// photographic templates of Framer and Webflow, and every new country exposed another scene the art could not draw.
// With this option the hero (a 16:9 landscape and a 4:5 portrait for phones) and 3–4 gallery pictures — or, for a clinic,
// the hero and each clinic's picture — are painted by SDXL on a worker machine (the "stills" kind of
// scripts/worker/chandra_worker.py, through ComfyUI, with whatever SDXL checkpoint is already on that machine; nothing
// is downloaded). The prompt is built from the brief's meaning: the scene the classifier picked (site-classify.js),
// the kind of house, the season, the place and its country.
//
// Rules:
//   - never fails the build: every picture keeps its drawn placeholder art until a painted one has arrived, and any
//     picture that could not be painted keeps the art with the reason in report.images.fallback;
//   - lease discipline: the worker must be up, idle, ready for stills and its card lock (D:/Models/fraymus/gpu.lock on
//     FRAYMUS-HOME) must not be held by someone else; the hub waits at most waitMs (default 60 s) for that, polling, and
//     one site job at a time on this hub. The worker itself takes the card lock while it paints; the hub never does;
//   - honesty: a generated picture is not a photo of the business. Every one is marked placeholder ['illustrative']
//     (publishing lists it and waits until a real photo replaces it or the owner confirms it in the Site CMS), carries
//     image.generated { prompt, seed, model, paintedOn }, and its alt text says "Illustrative picture";
//   - clinics: no people at all (no invented staff or patients): rooms, exteriors and calm abstract details only, and
//     the negative prompt forbids people, faces, text and logos for every site.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const clip = (s, n) => String(s ?? '').slice(0, n);
export const SITE_IMAGE_MODES = ['art', 'generated'];
export const PHOTO_WAIT_MS = 60_000;
// round 10: at most this many pictures (a hero's phone crop counts) are painted per build unless the brief asks for more
// (brief.maxSitePhotos); lower-priority slots keep their drawn art and are listed in report.skipped
export const PHOTO_CAP = 8;
export const PHOTO_SIZES = { landscape: { width: 1344, height: 768 }, portrait: { width: 832, height: 1024 }, square: { width: 1024, height: 1024 }, gallery: { width: 1152, height: 896 } };

const SCENE_PROMPT = {
  alpine: 'a wooden chalet hotel below snow-capped alpine peaks, pine forest',
  coastal: 'a whitewashed Mediterranean hotel above a turquoise bay, terraces and olive trees',
  shore: 'a shingled timber beach hotel on grassy dunes above the ocean',
  aegean: 'whitewashed cubic houses with blue domes on a cliff above the Aegean sea',
  medina: 'the courtyard of a Moroccan riad with zellige tiles, a fountain and orange trees',
  canal: 'gabled canal houses along a quiet canal with bicycles and bridges',
  desert: 'an adobe hotel among red rock desert hills and cacti',
  savanna: 'a canvas safari tent lodge on a golden savanna with acacia trees',
  japan: 'a traditional Japanese ryokan with dark timber, tiled roofs and a maple garden',
  eurocity: 'a stone townhouse hotel with iron balconies on an old European street',
  heritage: 'a restored merchant house hotel with ochre walls and a tiled roof in a heritage old town beside a river, glowing silk lanterns hanging along the eaves, wooden boats moored at the bank',
  vineyard: 'a white gabled wine estate among rows of vines, mountains behind',
  fjord: 'a timber hotel above a deep Norwegian fjord between steep cliffs',
  gulf: 'a modern beach resort with palms on the Arabian Gulf, glass towers on the skyline',
  tropical: 'a thatched-roof villa among coconut palms and lush jungle',
  tropicalTerraces: 'a thatched-roof villa above emerald rice terraces, coconut palms and jungle hills',
  volcanic: 'a low modern hotel on a moss-covered black lava field beside a steaming milky-blue geothermal lagoon, volcanic hills',
  forest: 'a wooden lodge at the edge of a pine forest by a lake',
  city: 'a boutique townhouse hotel on a city street',
  texture: 'a small boutique hotel facade with soft plaster arches',
};
const SE_ASIA = new Set(['ID', 'TH', 'MY', 'PH', 'VN', 'LK', 'KH', 'LA', 'MM', 'NP']);
const SEASON_PROMPT = { winter: 'winter, snow', spring: 'spring, fresh green', summer: 'summer', autumn: 'autumn colours' };
const STYLE = 'professional architectural travel photography, natural light, realistic, sharp focus, high detail, 35mm lens';
export const NEGATIVE = 'people, person, man, woman, child, face, hands, crowd, staff, doctor, nurse, patient, text, letters, words, watermark, logo, signage, brand name, blurry, deformed, distorted, cartoon, illustration, painting, drawing, 3d render, oversaturated, lowres';
const regionName = cc => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(String(cc).toUpperCase()) || ''; } catch { return ''; } };

/**
 * The photographic prompt for one picture. subject: hero | exterior | room | suite | dining | spa | garden | view |
 * clinic | clinicRoom | waiting. Returns { prompt, negative }.
 */
export function photoPrompt({ subject = 'hero', setting = 'texture', kind = null, season = 'summer', city = '', country = '', vertical = 'hospitality' } = {}) {
  const cc = String(country || '').toUpperCase();
  const place = [city, regionName(cc)].filter(Boolean).join(', ');
  const scene = setting === 'tropical' && SE_ASIA.has(cc) ? SCENE_PROMPT.tropicalTerraces : SCENE_PROMPT[setting] || SCENE_PROMPT.texture;
  const kindWord = { safari: 'safari lodge', ryokan: 'ryokan', wine: 'wine estate', spa: 'thermal spa', lodge: 'lodge' }[kind] || 'hotel';
  const where = place ? ` near ${place}` : '';
  const s = SEASON_PROMPT[season] || '';
  let what;
  if (vertical === 'clinic') {
    what = {
      clinic: `the exterior of a bright modern medical clinic building on a quiet street${where}, glass entrance, trees`,
      hero: `the exterior of a bright modern medical clinic building${where}, glass entrance, calm street, trees`,
      clinicRoom: 'an empty, clean, bright consulting room in a modern clinic, examination couch, plants, daylight',
      waiting: 'an empty calm clinic waiting area with wooden chairs, plants and soft daylight',
      about: 'an empty calm clinic waiting area with wooden chairs, plants and soft daylight',
    }[subject] || 'an empty, clean, bright reception of a modern clinic, plants, daylight';
    return { prompt: clip(`${what}, no people, ${STYLE}`, 1400), negative: NEGATIVE };
  }
  what = {
    hero: `wide establishing view of ${scene}${where}, the ${kindWord} in its landscape`,
    exterior: `${scene}${where}, the ${kindWord} seen from outside`,
    view: `the landscape around ${scene}${where}, wide view`,
    room: `an empty, calm ${kindWord} bedroom with natural materials, a large window looking out on ${scene}`,
    suite: `an empty spacious ${kindWord} suite with a sitting area and a window looking out on ${scene}`,
    dining: `an empty ${kindWord} restaurant table set for dinner, local food, view of ${scene}`,
    spa: setting === 'volcanic' ? `an empty steaming outdoor geothermal pool at a ${kindWord}${where}` : `an empty ${kindWord} spa pool with soft light, ${scene} beyond`,
    about: `the welcoming entrance and terrace of ${scene}${where}, a quiet corner of the ${kindWord}`,
    garden: `the garden terrace of ${scene}${where}, loungers, no people`,
  }[subject] || `${scene}${where}`;
  return { prompt: clip(`${what}, ${s ? `${s}, ` : ''}no people, ${STYLE}`, 1400), negative: NEGATIVE };
}

let holder = null;
/**
 * The default painter: SDXL stills on a worker. → async (items) => [{ ok, file, seed, model, error }] in order.
 * Waits ≤ waitMs for an idle worker whose card lock is free; otherwise every item fails with the reason (the caller
 * keeps the drawn art). Never throws.
 */
export function workerPainter({ waitMs = PHOTO_WAIT_MS, pollMs = 10_000, timeoutMs = 900_000, outDir, pick = null, run = null, sleep = ms => new Promise(r => setTimeout(r, ms)), clock = Date.now } = {}) {
  return async items => {
    const fail = why => items.map(() => ({ ok: false, error: why }));
    if (holder) return fail(`another site photo job holds the worker on this hub (${holder})`);
    holder = `site photos ${items.length}`;
    try {
      const w = await import('./workers.js');
      const pickFn = pick || w.pickWorker, runFn = run || w.runOnWorker;
      const deadline = clock() + Math.max(0, waitMs);
      let worker = null, why = '';
      for (;;) {
        const p = await pickFn('stills').catch(e => ({ worker: null, why: e.message }));
        if (p?.worker) {
          const lock = p.worker.gpuLock;
          if (lock?.held && !lock.mine) why = `${p.worker.name}'s card is locked by ${clip(lock.holder || `PID ${lock.pid}`, 80)}`;
          else { worker = p.worker; break; }
        } else why = clip(p?.why || 'no worker can paint stills', 300);
        // unavailable (no worker configured, unreachable, not ready) is not waited for; busy is, up to the deadline
        if (!/busy|locked/.test(why) || clock() + pollMs > deadline) return fail(why);
        await sleep(pollMs);
      }
      const id = `site-photos-${randomUUID().slice(0, 12)}`;
      const dir = outDir || join(process.cwd(), 'data', 'creations', id);
      mkdirSync(dir, { recursive: true });
      const r = await runFn(worker, { id, kind: 'stills', spec: { items }, purpose: `website pictures (${items.length})` }, { outDir: dir, timeoutMs });
      const detail = r.receipt?.detail?.items || [];
      return items.map((it, i) => {
        const d = detail[i], o = d?.ok ? r.outputs.find(x => x.name === d.file) : null;
        return o ? { ok: true, file: o.path, seed: d.seed, model: d.checkpoint || r.receipt?.detail?.checkpoint || 'sdxl', paintedOn: worker.name, seconds: d.seconds } : { ok: false, error: d?.error || 'not painted' };
      });
    } catch (e) { return fail(clip(e.message, 300)); } finally { holder = null; }
  };
}

const PHOTO_ALT = {
  en: 'Illustrative picture (generated, not a photo of this place): {what}', fr: 'Image d’illustration (générée, pas une photo de ce lieu) : {what}', es: 'Imagen ilustrativa (generada, no es una foto de este lugar): {what}',
  de: 'Illustrationsbild (generiert, kein Foto dieses Ortes): {what}', it: 'Immagine illustrativa (generata, non una foto di questo luogo): {what}', pt: 'Imagem ilustrativa (gerada, não é uma foto deste local): {what}',
  nl: 'Illustratieve afbeelding (gegenereerd, geen foto van deze plek): {what}', zh: '示意图（生成图片，并非此处实景）：{what}', ja: 'イメージ画像（生成画像であり、この場所の写真ではありません）：{what}',
  is: 'Myndskreyting (gerð með gervigreind, ekki ljósmynd af staðnum): {what}', ms: 'Gambar ilustrasi (dijana, bukan foto tempat ini): {what}', id: 'Gambar ilustrasi (dihasilkan, bukan foto tempat ini): {what}',
  ar: 'صورة توضيحية (مولَّدة، وليست صورة لهذا المكان): {what}',
};
/** The alt of a generated picture in one locale, from the art's alt (its "Placeholder image: …" prefix replaced). */
export function photoAlt(artAlt, lang) {
  const base = String(lang).split('-')[0];
  if (typeof artAlt !== 'string') return artAlt;
  const raw = artAlt;
  const what = String(raw).replace(/^[^:：]{2,60}[:：]\s*/, '');
  const tpl = PHOTO_ALT[base];
  if (tpl) return tpl.replace('{what}', what);
  return artAlt;   // keeps the art's own marking (e.g. needsTranslation) for languages without a phrase
}

/** The slots that fit the cap, best first (queue order within a priority). A hero's phone crop is one more picture. Pure. */
export function planPhotos(queue, cap = PHOTO_CAP) {
  const order = queue.map((q, i) => ({ q, i })).sort((a, b) => (a.q.priority ?? 3) - (b.q.priority ?? 3) || a.i - b.i);
  const keep = new Set(), skipped = [];
  let used = 0;
  for (const { q } of order) {
    const need = q.mobile ? 2 : 1;
    if (used + need <= cap) { keep.add(q); used += need; } else skipped.push({ image: q.name, reason: `over the cap of ${cap} pictures per build (brief.maxSitePhotos raises it); the drawn art stays` });
  }
  return { queue: queue.filter(q => keep.has(q)), skipped, items: used };
}

/**
 * Paint the queued pictures and swap them into their image objects (in place). queue: [{ image, subject, setting,
 * kind, season, city, country, vertical, size: 'landscape'|'gallery'|'square', mobile: bool, name }]. Every item that
 * fails keeps its art; the reason goes into the report. Returns { mode, requested, generated, fallback, seconds }.
 */
export async function applyGeneratedPhotos(queue, { imageDir, painter, sharp = null, max = PHOTO_CAP } = {}) {
  const t0 = Date.now();
  const plan = planPhotos(queue, max);
  queue = plan.queue;
  const report = { mode: 'generated', requested: queue.length, generated: 0, mobile: 0, fallback: [], skipped: plan.skipped, cap: max, paintedOn: null, model: null };
  if (!queue.length) return { ...report, seconds: 0 };
  sharp = sharp || (await import('sharp')).default;
  const items = [], slots = [];
  for (const q of queue) {
    const { prompt, negative } = photoPrompt(q);
    const size = PHOTO_SIZES[q.size] || PHOTO_SIZES.gallery;
    slots.push({ q, kind: 'main', prompt }); items.push({ prompt, negative, ...size, steps: 28, cfg: 6, seed: seedOf(q.name) });
    if (q.mobile) { slots.push({ q, kind: 'mobile', prompt }); items.push({ prompt, negative, ...PHOTO_SIZES.portrait, steps: 28, cfg: 6, seed: seedOf(`${q.name}-m`) }); }
  }
  const results = [];
  // the worker paints at most 8 pictures per job
  for (let i = 0; i < items.length; i += 8) {
    let part;
    try { part = await painter(items.slice(i, i + 8)); } catch (e) { part = items.slice(i, i + 8).map(() => ({ ok: false, error: clip(e.message, 200) })); }
    results.push(...items.slice(i, i + 8).map((_, k) => part?.[k] || { ok: false, error: 'no answer' }));
  }
  const done = new Map();
  for (const [i, slot] of slots.entries()) {
    const r = results[i], { q } = slot;
    if (!r?.ok) { report.fallback.push({ image: q.name + (slot.kind === 'mobile' ? ' (mobile)' : ''), reason: clip(r?.error || 'not painted', 200) }); continue; }
    try {
      const buf = r.buffer || readFileSync(r.file);
      const name = `${q.name}-photo${slot.kind === 'mobile' ? '-m' : ''}.jpg`;
      const meta = await sharp(buf).metadata();
      if (!meta.width || meta.width < 256) throw new Error('the painted picture is too small');
      writeFileSync(join(imageDir, name), await sharp(buf).jpeg({ quality: 88, mozjpeg: true }).toBuffer());
      if (!done.has(q)) done.set(q, {});
      done.get(q)[slot.kind] = { name, r, prompt: slot.prompt, width: meta.width, height: meta.height };
      report.paintedOn = r.paintedOn || report.paintedOn; report.model = r.model || report.model;
    } catch (e) { report.fallback.push({ image: q.name, reason: clip(e.message, 200) }); }
  }
  for (const [q, d] of done) {
    if (!d.main) { report.fallback.push({ image: q.name, reason: 'only the phone crop was painted; the drawn art stays' }); continue; }
    const im = q.image, art = im.art;
    im.src = d.main.name;
    if (d.mobile) { im.mobile = d.mobile.name; report.mobile++; }
    im.generated = { prompt: d.main.prompt, seed: d.main.r.seed ?? null, model: d.main.r.model || null, paintedOn: d.main.r.paintedOn || null, size: [d.main.width, d.main.height], replaces: art || null };
    delete im.art;
    if (im.alt && typeof im.alt === 'object') im.alt = Object.fromEntries(Object.entries(im.alt).map(([l, a]) => [l, photoAlt(a, l)]));
    im.placeholder = [...new Set([...(Array.isArray(im.placeholder) ? im.placeholder : []), 'illustrative'])];
    report.generated++;
  }
  return { ...report, seconds: Math.round((Date.now() - t0) / 100) / 10 };
}
const seedOf = s => { let h = 2166136261; for (const ch of String(s)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0; return h % 2147483647; };
