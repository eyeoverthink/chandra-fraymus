// The Cast: designed voices. VoiceStudio's designer only understands gender, age, pitch, style and accent,
// so the instruction is built from those and nothing else (temperament words would be ignored or misread).
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { randomInt, createHash } from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { getEntity, getComponent, setComponent, logEntity } from './store.js';

const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'unnamed';
const baseUrl = base => String(base || process.env.FRAYMUS_VOICESTUDIO_URL || 'http://127.0.0.1:3900').replace(/\/+$/, '');
const TIMEOUT_MS = 120_000;

const ACCENTS = ['american', 'british', 'australian', 'canadian', 'indian', 'irish', 'scottish', 'south african', 'new zealand'];

export function voiceInstruct(identity = {}) {
  const pres = `${identity.presentation || ''}`.toLowerCase();
  const all = [identity.presentation, identity.age, identity.history, identity.temperament, identity.voiceHint].map(x => String(x || '')).join(' ').toLowerCase();
  const parts = [];
  if (/\b(woman|female|girl|she|her)\b/.test(pres)) parts.push('female');
  else if (/\b(man|male|boy|he|him)\b/.test(pres)) parts.push('male');
  else if (/\b(woman|female|girl)\b/.test(all)) parts.push('female');
  else if (/\b(man|male|boy)\b/.test(all)) parts.push('male');
  const years = parseInt(String(identity.age ?? '').match(/\d+/)?.[0] ?? all.match(/\b(\d{1,3})[- ]year/)?.[1], 10);
  let band = null;
  if (Number.isFinite(years)) band = years < 13 ? 'child' : years < 20 ? 'teenager' : years < 35 ? 'young adult' : years < 55 ? 'middle-aged' : 'elderly';
  else if (/\b(elderly|old)\b/.test(all)) band = 'elderly';
  if (band) parts.push(band);
  if (/\b(deep|low|gravelly|gravel|baritone|bass)\b/.test(all)) parts.push('low pitch');
  else if (/\b(high|squeaky|bright)\b/.test(all)) parts.push('high pitch');
  if (/\bwhisper/.test(all)) parts.push('whisper');
  const accent = ACCENTS.find(x => new RegExp(`\\b${x}\\b`).test(all));
  if (accent) parts.push(`${accent} accent`);
  return parts.join(', ');
}

function sampleLine(identity, name) {
  const first = String(identity?.history || '').split(/(?<=[.!?])\s+/)[0]?.trim();
  if (first && first.split(/\s+/).length <= 20) return first;
  return `Hello, I'm ${name}.`;
}

async function post(fetchImpl, url, form) {
  const res = await fetchImpl(url, { method: 'POST', body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`VoiceStudio answered HTTP ${res.status}`);
  return res;
}

const extOf = type => /wav|wave/i.test(type || '') ? 'wav' : /mpeg|mp3/i.test(type || '') ? 'mp3' : /ogg/i.test(type || '') ? 'ogg' : 'wav';

export async function designCandidates(entityId, { n = 3, base, fetchImpl = fetch } = {}) {
  try {
    const e = getEntity(entityId);
    if (!e) return { error: `no such person ${entityId}` };
    const identity = getComponent(entityId, 'identity') || {};
    const instruct = voiceInstruct(identity);
    const text = sampleLine(identity, e.name);
    const dir = join(DATA_DIR, 'cast', entityId);
    mkdirSync(dir, { recursive: true });
    const seeds = new Set();
    const out = [];
    for (let k = 1; k <= Math.min(8, Math.max(1, n | 0)); k += 1) {
      let seed; do { seed = randomInt(1, 2 ** 31); } while (seeds.has(seed));
      seeds.add(seed);
      const form = new FormData();
      form.append('text', text); form.append('instruct', instruct); form.append('seed', String(seed)); form.append('language', 'en');
      const res = await post(fetchImpl, `${baseUrl(base)}/generate`, form);
      const ext = extOf(res.headers.get('content-type'));
      const file = join(dir, `voice-${k}.${ext}`);
      writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      out.push({ k, seed, file, ext, text, instruct });
    }
    writeFileSync(join(dir, 'voice-candidates.json'), JSON.stringify(out));
    logEntity(entityId, { component: 'voice', action: 'voice_candidates', detail: { n: out.length, seeds: out.map(c => c.seed), instruct } });
    return out;
  } catch (err) {
    console.error(`cast voice: candidates failed for ${entityId}: ${err.message}`);
    try { logEntity(entityId, { component: 'voice', action: 'voice_failed', detail: err.message }); } catch (e) { console.error(`cast voice: log failed: ${e.message}`); }
    return { error: err.message };
  }
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** The VoiceStudio profile name for a person: their name plus a short tag from the entity id, so two people whose
 *  names differ only in punctuation ("Ann-Lee" / "Ann Lee") never share a profile. */
export function profileName(entityId, name) {
  return `cast-${slug(name)}-${createHash('sha1').update(String(entityId)).digest('hex').slice(0, 6)}`;
}

/**
 * Keep candidate k as the person's voice: a VoiceStudio profile. Only for someone being built and waiting for a pick.
 * Errors carry .status: 404 no such person, 409 not waiting for a voice, 400 no candidates / no such candidate,
 * 502 VoiceStudio answered with an error or could not be reached.
 */
export async function chooseVoice(entityId, k, { fetchImpl = fetch, base } = {}) {
  const e = getEntity(entityId);
  if (!e) throw httpError(404, `no such person ${entityId}`);
  const current = getComponent(entityId, 'voice') || {};
  if (e.status !== 'building') throw httpError(409, `${e.name} is ${e.status}; a voice is chosen while they are being built`);
  if (current.profileId) throw httpError(409, `${e.name} already has a voice (${current.name})`);
  let list;
  try { list = JSON.parse(readFileSync(join(DATA_DIR, 'cast', entityId, 'voice-candidates.json'), 'utf8')); }
  catch (err) { throw httpError(400, `no candidates for ${entityId}; design them first (${err.message})`); }
  const wanted = parseInt(k, 10);
  const cand = Array.isArray(list) ? list.find(c => c.k === wanted) : null;
  if (!cand) throw httpError(400, `no candidate ${k} for ${entityId}`);
  const name = profileName(entityId, e.name);
  const form = new FormData();
  // A 'design' profile needs the voice designer's internal states (vd_states), which the candidates never had: VoiceStudio
  // answered 422 "design profiles require vd_states" on the first real pick (Saoirse Doherty, 2026-12-06). The profile is
  // made as a clone of the chosen sample instead: the sample is a synthetic voice, so it clones no real person, and the
  // voice is reproduced from that sample from now on. Seed and instruction are kept on our side for the record.
  form.append('name', name); form.append('kind', 'clone'); form.append('instruct', cand.instruct); form.append('seed', String(cand.seed));
  form.append('language', 'en'); form.append('ref_text', cand.text);
  form.append('ref_audio', new Blob([readFileSync(cand.file)], { type: cand.ext === 'mp3' ? 'audio/mpeg' : 'audio/wav' }), `voice-${wanted}.${cand.ext}`);
  let res;
  try { res = await fetchImpl(`${baseUrl(base)}/profiles`, { method: 'POST', body: form, signal: AbortSignal.timeout(TIMEOUT_MS) }); }
  catch (err) { throw httpError(502, `VoiceStudio could not be reached: ${err.message}`); }
  let profileId = name, existed = false;
  if (res.status === 409) existed = true;        // a profile with this name is already there (an earlier pick that was not recorded): it is the chosen one
  else if (!res.ok) {
    let why = '';
    try { why = String((await res.json())?.detail ?? '').slice(0, 200); } catch (err) { console.error(`cast voice: error reply for ${entityId} was not JSON: ${err.message}`); }
    throw httpError(502, `VoiceStudio answered HTTP ${res.status}${why ? `: ${why}` : ''}`);
  } else {
    let body = {};
    try { body = await res.json(); } catch (err) { console.error(`cast voice: profile reply for ${entityId} was not JSON: ${err.message}`); }
    profileId = body.id ?? body.profile_id ?? body.profile?.id ?? name;
  }
  const voice = { profileId, name, seed: cand.seed, instruct: cand.instruct, sample: relative(DATA_DIR, cand.file).split('\\').join('/'), ext: cand.ext, text: cand.text };
  setComponent(entityId, 'voice', voice);
  logEntity(entityId, { component: 'voice', action: 'voice_chosen', detail: { k: wanted, name, profileId, existed } });
  return { profileId, name, existed };
}
