/**
 * Piece A of the content engine (2026-12-10): a voice note becomes a transcript with word times.
 *
 * First choice: Whisper large-v3-turbo with word timestamps (media/word-times.js — CPU, offline, `python -I` with an
 * argument array, Hugging Face offline), heard directly on the voice note: speech needs no stem separation. If that
 * engine is missing or fails, the existing STT cascade (media/stt-engine.js: faster-whisper, then Windows SAPI) gives a
 * segment-level transcript. Every result says which timing it has — 'word', 'segment' or (typed text) 'none' — and why
 * the better one was not used. Nothing is ever replaced with a sample transcript: no words heard is a failure.
 */
import { existsSync, readFileSync } from 'node:fs';
import { vocalWordTimes } from '../media/word-times.js';

export const MAX_TRANSCRIPT_CHARS = 20_000;

/** Transcript text from word-timed segments. Pure. */
export const textOf = segments => (segments || []).map(s => s.text).join(' ').replace(/\s+([,.!?;:])/g, '$1').replace(/\s+/g, ' ').trim();

/** All words of the word-timed segments, in order. Pure. */
export const wordsOf = segments => (segments || []).flatMap(s => s.words || []);

/**
 * Hear one voice note. `wordTimes` and `stt` are injectable (tests). Resolves
 * { ok: true, transcript, timing, segments, words, engine, note? } or { ok: false, reason }; never throws.
 */
export async function transcribeVoiceNote(path, { wordTimes = vocalWordTimes, stt = null } = {}) {
  if (!path || !existsSync(path)) return { ok: false, reason: 'the voice note is not on disk' };
  const w = await wordTimes(path, { heardOn: 'voice note' });
  if (w?.ok) {
    const transcript = textOf(w.segments).slice(0, MAX_TRANSCRIPT_CHARS);
    if (transcript) return { ok: true, transcript, timing: 'word', segments: w.segments, words: wordsOf(w.segments), engine: w.model || 'whisper' };
  }
  const why = w?.reason || 'word timing gave no words';
  try {
    const sttFn = stt || (await import('../media/stt-engine.js')).sttTranscribe;
    const r = await sttFn(readFileSync(path));
    const transcript = String(r?.transcript || '').trim().slice(0, MAX_TRANSCRIPT_CHARS);
    if (!transcript) return { ok: false, reason: `no words heard: ${why}; the fallback engine heard nothing either` };
    const segments = (Array.isArray(r.segments) ? r.segments : []).map(s => ({ start: Number(s.start) || null, end: Number(s.end) || null, text: String(s.text || '').trim() }));
    return { ok: true, transcript, timing: 'segment', segments, words: [], engine: r.engine || 'stt', note: `word timing unavailable (${why}); segment timing from ${r.engine || 'the STT cascade'}` };
  } catch (e) {
    return { ok: false, reason: `no words heard: ${why}; fallback STT failed: ${String(e.message).slice(0, 200)}` };
  }
}

/** A typed transcript: same shape, no timing. */
export function typedTranscript(text) {
  const transcript = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TRANSCRIPT_CHARS);
  if (transcript.length < 40) return { ok: false, reason: 'the transcript is too short to write a week from (40 characters at least)' };
  return { ok: true, transcript, timing: 'none', segments: [], words: [], engine: 'typed' };
}
