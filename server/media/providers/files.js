/**
 * Where media-provider inputs may come from and where outputs go.
 * Inputs: a bare file name (or /media/<name>, /video/<name>) that exists in data/media or data/video.
 * Outputs: images -> data/media, video -> data/video, music -> data/music, voice -> data/tts, named <epoch ms>-<hex>.<ext>
 * like every other engine (the shelf sorts by that stamp).
 */
import { existsSync, mkdirSync, renameSync, copyFileSync, unlinkSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DATA_DIR } from '../../config.js';

export const DIRS = {
  media: join(DATA_DIR, 'media'), video: join(DATA_DIR, 'video'), music: join(DATA_DIR, 'music'), tts: join(DATA_DIR, 'tts'),
  work: join(DATA_DIR, 'creations', 'media-jobs'),
};
const SAFE = /^[\w.-]{1,160}$/;

/** A caller-named input file inside data/media or data/video, as { name, path }; throws code 'bad_file'. */
export function resolveMediaFile(ref) {
  const name = basename(String(ref ?? '').replace(/^\/(media|video)\//, ''));
  const bad = () => Object.assign(new Error('the file must be a picture or clip already in Chandra\'s media folders'), { code: 'bad_file' });
  if (!SAFE.test(name) || name.includes('..') || name !== String(ref ?? '').replace(/^\/(media|video)\//, '')) throw bad();
  for (const d of [DIRS.media, DIRS.video]) { const p = join(d, name); if (existsSync(p)) return { name, path: p }; }
  throw bad();
}

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac' };

export function newName(ext) { return `${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`; }

/** Move a provider's output into its shelf folder. Returns { file, url, mime }. */
export function placeOutput(path, mime, capability) {
  const ext = EXT[mime] || extname(path).slice(1).toLowerCase();
  const [dir, prefix] = mime.startsWith('video/') ? [DIRS.video, '/video/']
    : mime.startsWith('image/') ? [DIRS.media, '/media/']
    : capability === 'voice' ? [DIRS.tts, '/tts/'] : [DIRS.music, '/music/'];
  mkdirSync(dir, { recursive: true });
  const file = newName(ext);
  const dest = join(dir, file);
  try { renameSync(path, dest); } catch { copyFileSync(path, dest); try { unlinkSync(path); } catch {} }
  return { file, url: prefix + file, mime };
}

/** Text safe to show: the data folder's absolute path replaced. */
export const hidePaths = s => String(s ?? '').split(DATA_DIR).join('[data]');
