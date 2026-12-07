/**
 * Conform — make a finished clip exactly as long as was asked, and say how long it really is.
 *
 * A 30 s commercial came out 19.87 s and a short film's record said 10.13 s while the file held 9.46 s (audit
 * 2026-12-07). Here a clip shorter than its target holds its last frame (and pads its sound with quiet); a longer
 * one is cut, with a short fade on picture and sound so the cut is not a click. The length on disk is then read
 * back with ffprobe and that number, not the plan's, is what gets recorded.
 */
import { spawn } from 'node:child_process';

/** How close a conformed clip must land to its target, in seconds. */
export const CONFORM_TOLERANCE = 0.05;

const run = (cmd, args) => new Promise((res, rej) => {
  const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err = (err + d).slice(-4000); });
  p.on('error', rej);
  p.on('close', c => (c === 0 ? res(out) : rej(new Error(`${cmd} exited ${c}: ${err.trim().slice(-300)}`))));
});

/** Duration (container), and whether there is video and sound, read from the file itself. */
export async function probeMedia(path) {
  const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_entries', 'format=duration:stream=codec_type,r_frame_rate', path]));
  const v = (j.streams || []).find(s => s.codec_type === 'video'), a = (j.streams || []).some(s => s.codec_type === 'audio');
  const [num, den] = String(v?.r_frame_rate || '0/1').split('/').map(Number);
  return { seconds: Number(j.format?.duration) || 0, video: !!v, audio: a, fps: den ? num / den : 0 };
}
export const probeDuration = async path => (await probeMedia(path)).seconds;

/**
 * Conform `inPath` to `target` seconds into `outPath`. Picture: last frame held, or cut with a fade to black over
 * the last `fade` s. Sound: padded with quiet, or cut with a fade-out. Re-encodes (H.264 / AAC 48 kHz).
 * @returns {{ file, target, before, after, padded, trimmed, ok }}
 */
export async function conformLength(inPath, outPath, target, { fade = 0.25, crf = 18 } = {}) {
  if (!(target > 0)) throw new Error('conformLength needs a target length in seconds');
  const src = await probeMedia(inPath);
  if (!src.seconds) throw new Error('the clip has no length to conform');
  const T = +target.toFixed(3), pad = Math.max(0, T - src.seconds), trimmed = Math.max(0, src.seconds - T);
  const f = Math.min(fade, T / 4), st = Math.max(0, T - f).toFixed(3);
  const args = ['-y', '-v', 'error', '-i', inPath];
  const maps = [];
  if (src.video) {
    // cut on a whole frame nearest the target (trim=duration rounds up a frame: 10.13 s at 24 fps became 10.167)
    const cutAt = src.fps > 0 ? `trim=end_frame=${Math.max(1, Math.round(T * src.fps))}` : `trim=duration=${T}`;
    const vf = [pad > 0 ? `tpad=stop_mode=clone:stop_duration=${(pad + 0.5).toFixed(3)}` : null, cutAt, 'setpts=PTS-STARTPTS', trimmed > 0 ? `fade=t=out:st=${st}:d=${f.toFixed(3)}` : null].filter(Boolean).join(',');
    args.push('-filter:v', vf); maps.push('-map', '0:v:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p');
  }
  if (src.audio) {
    const af = [`apad=whole_dur=${T}`, `atrim=duration=${T}`, 'asetpts=PTS-STARTPTS', `afade=t=out:st=${st}:d=${f.toFixed(3)}`].join(',');
    args.push('-filter:a', af); maps.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  }
  await run('ffmpeg', [...args, ...maps, '-t', String(T), '-movflags', '+faststart', outPath]);
  const after = await probeDuration(outPath);
  return { file: outPath, target: T, before: +src.seconds.toFixed(3), after: +after.toFixed(3), padded: +pad.toFixed(3), trimmed: +trimmed.toFixed(3), ok: Math.abs(after - T) <= CONFORM_TOLERANCE };
}
