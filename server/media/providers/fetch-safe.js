/**
 * Outbound safety for media providers: which URLs a provider may be called at, and how a result file is brought home
 * (size cap, media type check, generated name). Provider URLs are https, or plain http only to this machine or the
 * private LAN (a worker, a self-hosted model).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const CAPS = { image: 30 * 1024 * 1024, video: 200 * 1024 * 1024, audio: 50 * 1024 * 1024 };
const ALLOWED = {
  image: { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' },
  video: { 'video/mp4': 'mp4', 'video/webm': 'webm' },
  audio: { 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac' },
};

function privateHost(h) {
  h = h.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h === '::1') return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export function assertProviderUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { throw Object.assign(new Error('provider url is not a url'), { code: 'bad_url' }); }
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && privateHost(u.hostname)) return u;
  throw Object.assign(new Error('provider urls must be https, or http on this machine or the private network'), { code: 'bad_url' });
}

/** Recognise a media file from its first bytes (many APIs answer application/octet-stream). */
export function sniffMime(buf) {
  const b = buf.subarray(0, 16);
  const s = b.toString('latin1');
  if (b[0] === 0x89 && s.slice(1, 4) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') return 'image/webp';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WAVE') return 'audio/wav';
  if (s.slice(4, 8) === 'ftyp') return 'video/mp4';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  if (s.startsWith('ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (s.startsWith('fLaC')) return 'audio/flac';
  if (s.startsWith('OggS')) return 'audio/ogg';
  return null;
}

/** Check a buffer's type against the kind and save it under outDir with a generated name. */
export function saveMedia(buf, { kind, outDir, declared = '' }) {
  if (buf.length > CAPS[kind]) throw new Error(`the provider's ${kind} is too large (${Math.round(buf.length / 1048576)} MB)`);
  const d = String(declared).split(';')[0].trim().toLowerCase();
  const mime = ALLOWED[kind][d] ? d : sniffMime(buf);
  if (!mime || !ALLOWED[kind][mime]) throw new Error(`the provider's answer is not an ${kind === 'image' ? 'image' : kind} file`);
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `provider-${Date.now()}-${randomBytes(4).toString('hex')}.${ALLOWED[kind][mime]}`);
  writeFileSync(path, buf);
  return { path, mime, bytes: buf.length };
}

async function readCapped(res, cap) {
  const len = Number(res.headers.get('content-length'));
  if (len && len > cap) throw new Error(`the provider's file is too large (${Math.round(len / 1048576)} MB)`);
  const chunks = [];
  let n = 0;
  for await (const c of res.body) {
    n += c.length;
    if (n > cap) { try { await res.body.cancel(); } catch {} throw new Error('the provider\'s file is too large'); }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Download (or read a Response) into outDir with the kind's cap and type check. */
export async function downloadCapped(source, { kind, outDir, headers = {}, fetchImpl = fetch, signal } = {}) {
  let res = source;
  if (typeof source === 'string') {
    assertProviderUrl(source);
    res = await fetchImpl(source, { headers, signal: signal ?? AbortSignal.timeout(300_000), redirect: 'follow' });
  }
  if (!res.ok) throw new Error(`the provider's file could not be fetched (HTTP ${res.status})`);
  const declared = res.headers.get('content-type') || '';
  const d = declared.split(';')[0].trim().toLowerCase();
  if (d && d !== 'application/octet-stream' && d !== 'binary/octet-stream' && !ALLOWED[kind][d]) {
    try { await res.body?.cancel(); } catch {}
    throw new Error(`the provider's answer is not an ${kind === 'image' ? 'image' : kind} file (${d})`);
  }
  const buf = await readCapped(res, CAPS[kind]);
  return saveMedia(buf, { kind, outDir, declared });
}

export const KIND_OF = { inpaint: 'image', t2v: 'video', i2v: 'video', music: 'audio', voice: 'audio' };
