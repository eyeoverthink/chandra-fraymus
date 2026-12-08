/**
 * Sharpness — a no-reference measure of how much fine detail a frame holds: the variance of its Laplacian (4-neighbour,
 * on 8-bit grey). A soft or upscaled frame has little edge energy and scores low; a sharp one scores high. It only
 * compares like with like: frames at the same size (e.g. two 1080×1920 deliveries of one shot, a crop of a 960×544 clip
 * against a native 544×960 clip), since the number grows with detail per pixel.
 *
 * Why (R7 media audit 2026-12-08, Halo gap 1): the generated shot was soft (960×544 upscaled 3.5× for 9:16) and nothing
 * measured it.
 */
import { spawn } from 'node:child_process';
import { createCanvas, loadImage } from '@napi-rs/canvas';

/** Variance of the 4-neighbour Laplacian of a grey image (Uint8Array or any array, w×h, row-major). Pure. */
export function laplacianVariance(gray, w, h) {
  if (w < 3 || h < 3) return 0;
  let n = 0, s = 0, s2 = 0;
  for (let y = 1; y < h - 1; y++) {
    const r = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = r + x, l = gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w] - 4 * gray[i];
      s += l; s2 += l * l; n++;
    }
  }
  const m = s / n;
  return s2 / n - m * m;
}

/** Grey bytes of an RGBA pixel array (Rec. 601 luma). Pure. */
export function greyOf(rgba) {
  const g = new Uint8Array(rgba.length / 4);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = Math.round(0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]);
  return g;
}

/** Sharpness of a still image file (PNG/JPEG). */
export async function imageSharpness(file) {
  const img = await loadImage(file), cv = createCanvas(img.width, img.height), g = cv.getContext('2d');
  g.drawImage(img, 0, 0);
  return +laplacianVariance(greyOf(g.getImageData(0, 0, img.width, img.height).data), img.width, img.height).toFixed(1);
}

const grab = (file, at, w, h) => new Promise((res, rej) => {
  const p = spawn('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = []; let err = '';
  p.stdout.on('data', d => out.push(d)); p.stderr.on('data', d => { err = (err + d).slice(-400); }); p.on('error', rej);
  p.on('close', c => { const b = Buffer.concat(out); return c === 0 && b.length >= w * h ? res(b.subarray(0, w * h)) : rej(new Error(`ffmpeg could not read a frame at ${at} s: ${err.trim()}`)); });
});

/**
 * Sharpness of a clip at its own size: the mean Laplacian variance of frames at 25 %, 50 % and 75 % of its length.
 * @param info { width, height, seconds } (probeClip)
 */
export async function clipSharpness(file, info) {
  const vals = [];
  for (const f of [0.25, 0.5, 0.75]) vals.push(laplacianVariance(await grab(file, (info.seconds * f).toFixed(3), info.width, info.height), info.width, info.height));
  return +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1);
}
