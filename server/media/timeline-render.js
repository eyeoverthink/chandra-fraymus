/**
 * Render a timeline to one video with ffmpeg (CPU only: no GPU lease). Each clip is cut to its trim window, letterboxed
 * to the timeline's size, set to its frame rate, and fitted to its length: 'trim' cuts, 'pad' holds the last frame,
 * 'speed' changes the speed (picture and sound). Clips without sound get silence, so the sound track never breaks.
 * An optional music bed is mixed under the clips' sound. The output length is read back and checked.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { getTimeline, effectiveLength } from './timeline.js';
import { createJob, enqueue } from './providers/jobs.js';
import { DIRS, newName, hidePaths, resolveMediaFile } from './providers/files.js';

const bad = (code, msg, extra = {}) => Object.assign(new Error(msg), { code, ...extra });
const f3 = n => String(+Number(n).toFixed(3));

function run(cmd, args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('cancelled'));
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = () => { try { p.kill(); } catch {} };
    signal?.addEventListener('abort', kill, { once: true });
    p.on('close', () => signal?.removeEventListener('abort', kill));
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err = (err + d).slice(-4000); });
    p.on('error', reject);
    p.on('close', c => (c === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${c}: ${err.trim().slice(-300)}`))));
  });
}

/** Length, size, frame rate and whether there is sound, read from the file. */
export async function probeClip(path) {
  const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate', path]));
  const v = (j.streams || []).find(s => s.codec_type === 'video');
  const [num, den] = String(v?.r_frame_rate || '0/1').split('/').map(Number);
  return { seconds: Number(j.format?.duration) || 0, width: v?.width || 0, height: v?.height || 0, fps: den ? num / den : 0, audio: (j.streams || []).some(s => s.codec_type === 'audio') };
}

/** atempo accepts 0.5..2 per stage; chain stages for other factors. */
function atempoChain(factor) {
  const parts = [];
  let f = factor;
  while (f > 2) { parts.push('atempo=2'); f /= 2; }
  while (f < 0.5) { parts.push('atempo=0.5'); f /= 0.5; }
  parts.push(`atempo=${f3(f)}`);
  return parts.join(',');
}

/**
 * ffmpeg arguments for a render. `clips`: [{ clip, path, probe: { seconds, audio } }] in order.
 * Pure: the same input always gives the same arguments.
 */
export function buildRenderArgs(timeline, clips, outPath, { musicPath = null, total = null } = {}) {
  const { width: W, height: H, fps: FPS } = timeline;
  const args = ['-v', 'error', '-y'];
  const graph = [];
  let sum = 0;
  clips.forEach(({ clip, path, probe }, i) => {
    const start = clip.trimIn || 0;
    const avail = Math.max(0.1, (clip.trimOut ?? probe.seconds) - start);
    const len = effectiveLength(clip, probe.seconds);
    sum += len;
    args.push('-ss', f3(start), '-t', f3(avail), '-i', path);
    const v = [`[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1`];
    const speed = clip.fit === 'speed' && Math.abs(len - avail) > 0.01;
    if (speed) v.push(`setpts=${f3(len / avail)}*PTS`);
    v.push(`fps=${f3(FPS)}`, 'format=yuv420p');
    if (!speed && len > avail + 0.01) v.push(`tpad=stop_mode=clone:stop_duration=${f3(len - avail)}`);
    v.push(`trim=duration=${f3(len)}`, 'setpts=PTS-STARTPTS');
    graph.push(`${v.join(',')}[v${i}]`);
    if (probe.audio) {
      const a = [`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo`];
      if (speed) a.push(atempoChain(avail / len));
      a.push('apad', `atrim=duration=${f3(len)}`, 'asetpts=PTS-STARTPTS');
      graph.push(`${a.join(',')}[a${i}]`);
    } else {
      graph.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${f3(len)},aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`);
    }
  });
  graph.push(`${clips.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${clips.length}:v=1:a=1[v][a]`);
  let audioOut = '[a]';
  if (musicPath) {
    const m = clips.length;
    args.push('-stream_loop', '-1', '-i', musicPath);
    graph.push(`[${m}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=duration=${f3(total ?? sum)},volume=0.35[mb]`);
    graph.push('[a][mb]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[am]');
    audioOut = '[am]';
  }
  args.push('-filter_complex', graph.join(';'), '-map', '[v]', '-map', audioOut,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', outPath);
  return args;
}

/** Start rendering a timeline. Refuses (clips_missing, listing them) while a clip has no file. */
export async function renderTimeline(timelineId) {
  const t = getTimeline(timelineId);
  if (!t) throw bad('not_found', 'no such timeline');
  if (!t.clips.length) throw bad('bad_input', 'the timeline has no clips');
  const missing = t.clips.filter(c => !c.file).map(c => c.id);
  if (missing.length) throw bad('clips_missing', `${missing.length} clip(s) have no video yet: generate them or pick files`, { clips: missing });
  const parts = t.clips.map(c => ({ clip: c, path: resolveMediaFile(c.file).path }));
  let musicPath = null;
  if (t.musicFile) { const p = join(DIRS.music, t.musicFile); if (existsSync(p)) musicPath = p; }
  const job = createJob({ capability: 'render', providerId: 'local-ffmpeg', input: { timelineId: t.id, clips: t.clips.map(c => c.id) } });
  enqueue(job, async ctx => {
    ctx.onProgress('reading clips', 0.05);
    for (const p of parts) p.probe = await probeClip(p.path);
    const total = parts.reduce((s, p) => s + effectiveLength(p.clip, p.probe.seconds), 0);
    mkdirSync(DIRS.video, { recursive: true });
    const file = newName('mp4');
    const out = join(DIRS.video, file);
    ctx.onProgress('rendering', 0.2);
    const drop = () => { try { if (existsSync(out)) unlinkSync(out); } catch {} };   // a failed or cancelled render leaves nothing on the shelf
    try {
      await run('ffmpeg', buildRenderArgs(t, parts, out, { musicPath, total }), { signal: ctx.signal });
      const got = await probeClip(out);
      if (Math.abs(got.seconds - total) > 0.1 + 1 / t.fps) throw new Error(`the render is ${got.seconds.toFixed(2)} s, expected ${total.toFixed(2)} s`);
      if (ctx.signal?.aborted) { drop(); throw new Error('cancelled'); }
      return { file, url: `/video/${file}`, seconds: +got.seconds.toFixed(3), width: got.width, height: got.height };
    } catch (e) { drop(); throw new Error(hidePaths(e.message)); }
  }, { lane: 'cpu' });
  return { jobId: job.id };
}

/** A small first-frame JPEG for a clip card, cached in data/video/.thumbs. */
export async function thumbnailFor(file) {
  const src = resolveMediaFile(file).path;
  const dir = join(DIRS.video, '.thumbs');
  const out = join(dir, `${file}.jpg`);
  if (existsSync(out)) return out;
  mkdirSync(dir, { recursive: true });
  await run('ffmpeg', ['-v', 'error', '-y', '-ss', '0.1', '-i', src, '-frames:v', '1', '-vf', 'scale=240:-2', out]);
  return out;
}
