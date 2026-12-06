// Sources and hand-offs for Content Repurposing.
// A source is pasted text, a shelf item (drafts, wiki pages, reports, documents, spoken audio, films) or a file
// attached on the home screen. A hand-off starts one of the real makers with that source and returns its job id.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';

export const SOURCE_MAX_CHARS = 20000;
const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);

/** The makers the panel can hand a source to. `status` is where the job is followed; null = the call answers at once. */
export const MAKERS = [
  { id: 'film', label: 'Short explainer film', route: '/api/repurpose/film', status: '/api/studio/create/:id',
    about: 'Make draws a flat or stick-figure film narrated from the source; the source is its only fact base and the finished film is fact-checked against it.' },
  { id: 'narration', label: 'Narrated audio', route: '/api/tts/speak', status: null,
    about: 'Reads the text aloud with the speech engine (first 5,000 characters) and saves the audio on the shelf.' },
  { id: 'picture', label: 'Picture in a style', route: '/api/looks/generate', status: '/api/looks/jobs/:id',
    about: 'Paints one picture of the subject in a named style.' },
  { id: 'music', label: 'Background music', route: '/api/music', status: '/api/music/:id',
    about: 'Composes an instrumental bed that fits the source (ACE-Step on a worker machine).' },
  { id: 'chain', label: 'Chain', route: '/api/make-chains/run', status: '/api/make-chains/runs/:id',
    about: 'Runs a built-in chain of makers with the source as its input.',
    chains: [
      { id: 'story-to-short', name: 'Story → flat story short' },
      { id: 'topic-to-explainer-pack', name: 'Topic → storyboard → art + camera + voice' },
      { id: 'story-to-game-page', name: 'Story → playable page' },
    ] },
];

let attachmentStore = null;
async function attachments() {
  if (!attachmentStore) {
    const { createAttachmentStore } = await import('../fraymus-os/attachments.js');
    attachmentStore = createAttachmentStore({ db });
  }
  return attachmentStore;
}

/** Home-screen attachments that can carry text (documents, text, audio, pictures for OCR). */
export function listAttachmentSources(limit = 40) {
  try {
    return db.prepare(`SELECT id, name, kind, mime, bytes, created_at AS createdAt FROM fraymus_os_attachments
      WHERE kind IN ('text', 'document', 'audio', 'image') ORDER BY created_at DESC LIMIT ?`).all(limit);
  } catch (e) {
    if (/no such table/.test(e.message)) return [];
    throw e;
  }
}

async function transcribe(path, name) {
  const warnings = [];
  try {
    const { pickWorker, runOnWorker } = await import('../media/workers.js');
    const picked = await pickWorker('transcribe');
    if (picked.worker) {
      const ext = (name.match(/\.([a-z0-9]+)$/i) || [, 'wav'])[1];
      const outDir = join(DATA_DIR, 'uploads', `repurpose-${Date.now().toString(36)}-transcript`);
      mkdirSync(outDir, { recursive: true });
      const r = await runOnWorker(picked.worker, { id: `rp-stt-${Date.now().toString(36)}`, kind: 'transcribe', spec: {}, files: { [`audio.${ext}`]: readFileSync(path) }, purpose: `repurpose transcript of ${name}` }, { outDir, timeoutMs: 900_000 });
      const f = r.outputs.find(o => o.name === 'transcript.json');
      if (f) {
        const text = JSON.parse(readFileSync(f.path, 'utf8')).map(s => s.text).join(' ').replace(/\s+/g, ' ').trim();
        if (text) return { text, method: `whisper:${picked.worker.name}`, warnings };
      }
      warnings.push('the worker sent no transcript');
    } else warnings.push(`no machine can run Whisper (${String(picked.why).slice(0, 120)})`);
  } catch (e) { warnings.push(`Whisper on a worker failed (${String(e.message).slice(0, 120)})`); }
  const { sttTranscribe } = await import('../media/stt-engine.js');
  const result = await sttTranscribe(path);
  const text = String(result.transcript ?? result.text ?? '').trim();
  const out = warnings.map(w => `${w}; used this machine's speech engine instead.`);
  if (typeof result.confidence === 'number' && result.confidence < 0.5) out.push(`The local speech engine is unsure of this transcript (confidence ${result.confidence.toFixed(2)}); check it before using it.`);
  return { text, method: `stt:${result.engine || 'local'}`, warnings: out };
}

async function recordedPrompt(file) {
  try {
    const { mediaMetaFor } = await import('../media/media-meta.js');
    const m = mediaMetaFor([file]).get(file);
    return m?.prompt ? { prompt: m.prompt, op: m.op } : null;
  } catch (e) { console.error('[repurpose] media meta:', e.message); return null; }
}

/** Text of one source. Throws {status} errors the route turns into JSON. */
export async function loadSource({ type, kind, id }) {
  const done = (r) => {
    const text = String(r.text || '').trim();
    if (!text) throw Object.assign(new Error(r.empty || 'this source has no text to repurpose'), { status: 422 });
    return { title: r.title || id, method: r.method || 'text', warnings: r.warnings || [], chars: text.length, truncated: text.length > SOURCE_MAX_CHARS, text: clip(text, SOURCE_MAX_CHARS) };
  };

  if (type === 'attachment') {
    const store = await attachments();
    const read = await store.readText(id);
    return done({ title: read.row?.name, text: read.text, method: read.method, warnings: read.warnings });
  }

  const { readArtifact, mediaFile } = await import('../hermes/free-tools.js');
  if (['draft', 'wiki', 'report', 'client', 'skill'].includes(kind)) {
    const a = readArtifact(kind, id);
    if (!a) throw Object.assign(new Error('that shelf item was not found'), { status: 404 });
    return done({ title: a.title, text: a.text, method: kind });
  }
  if (kind === 'document') {
    const up = /^upload\/(att_[0-9a-f]{16})$/.exec(id);
    if (up) return loadSource({ type: 'attachment', id: up[1] });
    const m = /^creations\/([\w.-]+)\/([\w.-]+\.pdf)$/i.exec(id);
    if (!m) throw Object.assign(new Error('that document cannot be read'), { status: 404 });
    const path = join(DATA_DIR, 'creations', m[1], m[2]);
    if (!existsSync(path)) throw Object.assign(new Error('that document was not found'), { status: 404 });
    const { parseDocument } = await import('../documents/parse.js');
    const doc = await parseDocument(readFileSync(path), 'application/pdf');
    return done({ title: m[2], text: doc.text, method: 'pdf', warnings: doc.warnings || [], empty: 'this PDF has no text layer (comic pages are pictures)' });
  }
  if (['audio', 'video', 'image'].includes(kind)) {
    const f = mediaFile(kind, id);
    if (!f) throw Object.assign(new Error('that shelf file was not found'), { status: 404 });
    if (kind === 'audio') {
      try {
        const row = db.prepare('SELECT text FROM narrations WHERE audio_url = ? LIMIT 1').get(`/tts/${id}`);
        if (row?.text) return done({ title: id, text: row.text, method: 'narration text (stored when it was spoken)' });
      } catch (e) { if (!/no such table/.test(e.message)) console.error('[repurpose] narration text:', e.message); }
    }
    if (kind === 'image') {
      const rec = await recordedPrompt(id);
      return done({ title: id, text: rec?.prompt, method: rec ? `the prompt recorded when it was made (${rec.op})` : 'none',
        empty: 'a picture has no text; this one has no recorded prompt either. Attach it on the home screen to read any words in it by OCR.' });
    }
    const heard = await transcribe(f.path, id);
    const rec = await recordedPrompt(id);
    if (!heard.text && rec) return done({ title: id, text: rec.prompt, method: `the prompt recorded when it was made (${rec.op})`, warnings: [...heard.warnings, 'nothing was heard in it'] });
    return done({ title: id, text: heard.text, method: heard.method, warnings: heard.warnings, empty: 'nothing was heard in it and it has no recorded prompt' });
  }
  throw Object.assign(new Error(`a ${kind || 'unknown'} item has no text to repurpose`), { status: 422 });
}

/** The subject line of a source: its title, else its first sentence, short. */
export function subjectOf(text, title = '') {
  const t = String(title || '').replace(/\.(md|pdf|txt|mp3|wav|mp4)$/i, '').replace(/^\d{13}-/, '').trim();
  if (t && !/^[\w-]{20,}$/.test(t)) return clip(t, 90);
  const first = String(text || '').replace(/^#+\s*/, '').split(/(?<=[.!?])\s|\n/).find(s => s.trim()) || 'this subject';
  return clip(first.trim(), 90);
}

/** Hand the source to Make as a short explainer film; the source is supplied as its facts. */
export async function startFilmFromSource({ text, title, style = 'flat', seconds = 45, format = '16:9', sourceLabel } = {}, { create } = {}) {
  const body = String(text || '').trim();
  if (body.length < 80) return { accepted: false, status: 400, reason: 'too_short', message: 'The source needs at least 80 characters to make a film from.' };
  const look = style === 'stick' ? 'stick' : 'flat';
  const secs = Math.min(90, Math.max(15, parseInt(seconds, 10) || 45));
  const fmt = ['16:9', '9:16', '1:1'].includes(format) ? format : '16:9';
  const subject = subjectOf(body, title);
  const request = `a ${secs} second ${look === 'stick' ? 'stick figure' : 'flat'} explainer about ${subject}`;
  const makeFilm = create || (await import('../media/make.js')).createFromRequest;
  const r = await makeFilm({ request, style: look, seconds: secs, format: fmt,
    facts: { text: clip(body, 6000), source: clip(String(sourceLabel || title || 'repurposed source'), 160) }, source: 'api' });
  return { ...r, request, subject };
}
