/**
 * Pure helpers for Creation Studio: build the POST body a maker needs, and pick brand-kit option lists.
 * Kept out of the React panel so they are unit-tested.
 */

/** Flatten a maker form into the JSON body `/api/studio/create` (and sibling makers) expect. */
export function buildMakerBody(maker, form = {}) {
  if (!maker) return {};
  if (maker.id === 'commercial') {
    const commercial = {};
    if (form.brand) commercial.brand = String(form.brand).trim();
    if (form.logo) commercial.logo = form.logo;
    if (form.product) commercial.product = form.product;
    if (form.music) commercial.music = form.music;
    if (form.voice) commercial.voice = form.voice;
    const body = { request: String(form.request || '').trim(), style: 'commercial', commercial };
    if (form.seconds !== undefined && form.seconds !== '') body.seconds = Number(form.seconds);
    if (form.voice) body.voice = form.voice;
    return body;
  }
  if (maker.id === 'release') {
    const note = String(form.request || '').trim();
    return { request: note || 'release of this song', style: 'release', song: form.song };
  }
  const body = {};
  for (const f of maker.fields || []) {
    const v = form[f.key];
    if (v === undefined || v === '' || v === false) continue;
    body[f.key] = f.type === 'number' ? Number(v) : v;
  }
  if (maker.consent && form.realFace) { body.realFace = true; body.consent = !!form.consent; }
  return body;
}

/** Songs a commercial/release maker may pick (finished music jobs only). */
export function musicOptions(songs = []) {
  return (songs || [])
    .filter(s => s && s.status === 'completed' && (s.file || s.id))
    .map(s => ({ value: s.id, label: `${String(s.plan?.title || s.request || s.id).slice(0, 60)} — ${s.id}` }));
}

/** Voice choices for a commercial: auto, silent, plus any named VoiceStudio / cascade / cast voices. */
export function voiceOptions({ voiceStudio = null, voices = null, allowed = [] } = {}) {
  const out = [{ value: '', label: 'auto (studio picks)' }, { value: 'silent', label: 'silent (no voice)' }];
  const named = new Set();
  for (const v of Object.values(voiceStudio?.voices || {})) if (typeof v === 'string' && v) named.add(v);
  for (const v of Object.values(voices || {})) {
    if (typeof v === 'string' && v) named.add(v);
    else if (v && typeof v.voice === 'string' && v.voice) named.add(v.voice);
  }
  for (const v of allowed || []) if (typeof v === 'string' && v) named.add(v);
  for (const v of [...named].sort()) out.push({ value: v, label: v });
  return out;
}

/** Brand-kit shelf picks the commercial route accepts (PNG/JPEG/WebP in data/media). */
export function brandKitImages(artifacts = []) {
  return (artifacts || []).filter(a => a && /\.(png|jpe?g|webp)$/i.test(String(a.id || a.value || '')))
    .map(a => ({ value: a.id || a.value, label: a.label || `${String(a.title || a.id || a.value).slice(0, 60)} — ${a.id || a.value}` }));
}
