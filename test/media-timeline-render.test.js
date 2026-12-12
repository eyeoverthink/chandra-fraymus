import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

const ffmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const dir = mkdtempSync(join(tmpdir(), 'chandra-media-render-'));
process.env.CHANDRA_DATA_DIR = dir;
const { db } = await import('../server/db.js');
const tl = await import('../server/media/timeline.js');
const { buildRenderArgs, renderTimeline, probeClip, thumbnailFor } = await import('../server/media/timeline-render.js');
const { getJob } = await import('../server/media/providers/jobs.js');

after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
async function until(fn, ms = 120_000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } throw new Error('timed out'); }

test('buildRenderArgs is deterministic for a fixed input', () => {
  const timeline = { width: 1280, height: 720, fps: 24 };
  const clips = [
    { clip: { trimIn: 0, trimOut: 1.5, duration: null, fit: 'trim' }, path: 'one.mp4', probe: { seconds: 2, audio: true } },
    { clip: { trimIn: 0, trimOut: null, duration: 4, fit: 'pad' }, path: 'two.mp4', probe: { seconds: 3, audio: false } },
    { clip: { trimIn: 0, trimOut: null, duration: 1, fit: 'speed' }, path: 'three.mp4', probe: { seconds: 2, audio: true } },
  ];
  const a = buildRenderArgs(timeline, clips, 'out.mp4');
  assert.deepEqual(a, buildRenderArgs(timeline, clips, 'out.mp4'));
  const graph = a[a.indexOf('-filter_complex') + 1];
  assert.match(graph, /scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720/);
  assert.match(graph, /tpad=stop_mode=clone:stop_duration=1(\.0+)?[,;\]]/);
  assert.match(graph, /setpts=0\.5\*PTS/);
  assert.match(graph, /atempo=2/);
  assert.match(graph, /anullsrc=r=48000:cl=stereo/);
  assert.match(graph, /concat=n=3:v=1:a=1/);
  assert.equal(a.at(-1), 'out.mp4');
  const withMusic = buildRenderArgs(timeline, clips, 'out.mp4', { musicPath: 'bed.mp3', total: 6.5 });
  assert.match(withMusic[withMusic.indexOf('-filter_complex') + 1], /amix=inputs=2/);
});

test('cancelling a running render stops ffmpeg and leaves no file on the shelf', { skip: !ffmpeg && 'ffmpeg missing' }, async () => {
  const { readdirSync } = await import('node:fs');
  const { cancelJob } = await import('../server/media/providers/jobs.js');
  const vdir = join(dir, 'video'); mkdirSync(vdir, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=40', '-c:v', 'libx264', '-preset', 'ultrafast', '-y', join(vdir, 'long.mp4')], { windowsHide: true });
  const t = tl.createTimeline({ title: 'cancel test', width: 1920, height: 1080, fps: 30 });
  tl.addClip(t.id, { source: 'file', file: 'long.mp4' });
  const before = new Set(readdirSync(vdir));
  const { jobId } = await renderTimeline(t.id);
  await until(() => getJob(jobId).stage === 'rendering');
  cancelJob(jobId);
  const job = await until(() => { const j = getJob(jobId); return ['done', 'failed', 'cancelled'].includes(j.status) && j; }, 20_000);
  assert.equal(job.status, 'cancelled');
  await new Promise(r => setTimeout(r, 500));
  const added = readdirSync(vdir).filter(f => !before.has(f) && f.endsWith('.mp4'));
  assert.deepEqual(added, []);
});

test('render mixes sizes, frame rates and a clip without sound into one file of the right length', { skip: !ffmpeg && 'ffmpeg missing' }, async () => {
  const vdir = join(dir, 'video'); mkdirSync(vdir, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-shortest', '-c:v', 'libx264', '-c:a', 'aac', '-y', join(vdir, 'one.mp4')], { windowsHide: true });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=3', '-c:v', 'libx264', '-y', join(vdir, 'two.mp4')], { windowsHide: true });
  const t = tl.createTimeline({ title: 'render test', width: 1280, height: 720, fps: 24 });
  tl.addClip(t.id, { source: 'file', file: 'one.mp4', trimIn: 0, trimOut: 1.5 });
  tl.addClip(t.id, { source: 'file', file: 'two.mp4', duration: 4, fit: 'pad' });
  const { jobId } = await renderTimeline(t.id);
  const job = await until(() => { const j = getJob(jobId); return ['done', 'failed'].includes(j.status) && j; });
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.providerId, 'local-ffmpeg');
  assert.equal(job.capability, 'render');
  const out = join(vdir, job.output.file);
  assert.ok(existsSync(out));
  const p = await probeClip(out);
  assert.equal(p.width, 1280); assert.equal(p.height, 720);
  assert.equal(p.audio, true);
  assert.ok(Math.abs(p.seconds - 5.5) <= 0.1, `length ${p.seconds}`);
  assert.equal(job.output.url, `/video/${job.output.file}`);
  const thumb = await thumbnailFor('one.mp4');
  assert.ok(existsSync(thumb));
});
