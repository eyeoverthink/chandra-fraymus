import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-timeline-'));
process.env.CHANDRA_DATA_DIR = dir;
const { db } = await import('../server/db.js');
const reg = await import('../server/media/providers/registry.js');
const tl = await import('../server/media/timeline.js');
const { installTimelineRoutes } = await import('../server/media/timeline-routes.js');
const { renderTimeline } = await import('../server/media/timeline-render.js');
const { getJob } = await import('../server/media/providers/jobs.js');

const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
let failNext = false;
const fake = {
  capabilities: () => ['t2v', 'i2v'],
  status: async () => ({ ready: true, why: '' }),
  run: async (i, cap, input, ctx) => {
    if (failNext) { failNext = false; throw new Error('the model fell over'); }
    mkdirSync(ctx.outDir, { recursive: true });
    const p = join(ctx.outDir, 'c.mp4'); writeFileSync(p, mp4);
    return { files: [{ path: p, mime: 'video/mp4' }], meta: {} };
  },
};

before(() => {
  reg.registerAdapter('fake', fake);
  const cfg = join(dir, 'p.json');
  writeFileSync(cfg, JSON.stringify([{ id: 'fake-video', type: 'fake', capabilities: ['t2v', 'i2v'] }]));
  reg.loadProviders({ path: cfg, env: {} });
  mkdirSync(join(dir, 'video'), { recursive: true });
  for (const f of ['a.mp4', 'b.mp4', 'c.mp4']) writeFileSync(join(dir, 'video', f), mp4);
});
after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); } throw new Error('timed out'); }

test('clips keep their order and reorder needs a permutation of the clip ids', () => {
  const t = tl.createTimeline({ title: 'Agent intro' });
  assert.deepEqual([t.width, t.height, t.fps], [1280, 720, 24]);
  const a = tl.addClip(t.id, { source: 'file', file: 'a.mp4' });
  const b = tl.addClip(t.id, { source: 'file', file: 'b.mp4' });
  const c = tl.addClip(t.id, { source: 'file', file: 'c.mp4' });
  assert.deepEqual(tl.getTimeline(t.id).clips.map(x => x.id), [a.id, b.id, c.id]);
  tl.reorderClips(t.id, [c.id, a.id, b.id]);
  assert.deepEqual(tl.getTimeline(t.id).clips.map(x => x.id), [c.id, a.id, b.id]);
  assert.throws(() => tl.reorderClips(t.id, [c.id, a.id]), e => e.code === 'bad_order');
  assert.throws(() => tl.reorderClips(t.id, [c.id, a.id, a.id]), e => e.code === 'bad_order');
});

test('delete re-packs positions', () => {
  const t = tl.createTimeline({ title: 'x' });
  const ids = ['a.mp4', 'b.mp4', 'c.mp4'].map(f => tl.addClip(t.id, { source: 'file', file: f }).id);
  tl.deleteClip(ids[1]);
  assert.deepEqual(tl.getTimeline(t.id).clips.map(x => [x.id, x.position]), [[ids[0], 0], [ids[2], 1]]);
});

test('effectiveLength: duration wins, else trim window, never below 0.1', () => {
  assert.equal(tl.effectiveLength({ trimIn: 1, trimOut: 3, duration: null }, 10), 2);
  assert.equal(tl.effectiveLength({ trimIn: 1, trimOut: null, duration: null }, 10), 9);
  assert.equal(tl.effectiveLength({ trimIn: 0, trimOut: 3, duration: 5 }, 10), 5);
  assert.equal(tl.effectiveLength({ trimIn: 9.99, trimOut: null, duration: null }, 10), 0.1);
});

test('a file clip must be a video already in data/video; bad trims are refused', () => {
  const t = tl.createTimeline({ title: 'x' });
  assert.throws(() => tl.addClip(t.id, { source: 'file', file: '../chandra.db' }), e => e.code === 'bad_file');
  assert.throws(() => tl.addClip(t.id, { source: 'file', file: 'a.mp4', trimIn: 3, trimOut: 2 }), e => e.code === 'bad_input');
  assert.throws(() => tl.addClip(t.id, { source: 'job', spec: { capability: 't2v', seconds: 3 } }), e => e.code === 'bad_input');
});

test('generateClip fills the clip file when its job finishes', async () => {
  const t = tl.createTimeline({ title: 'x' });
  const c = tl.addClip(t.id, { source: 'job', spec: { capability: 't2v', prompt: 'a robot bows', seconds: 3, providerId: 'fake-video' } });
  assert.equal(tl.clipStatus(tl.getClip(c.id)).state, 'needs-generate');
  const { jobId } = await tl.generateClip(c.id);
  await until(() => getJob(jobId).status === 'done');
  const clip = await until(() => { const x = tl.getClip(c.id); return x.file && x; });
  assert.match(clip.file, /\.mp4$/);
  assert.equal(tl.clipStatus(clip).state, 'ready');
});

test('a failed job shows the clip as failed with the reason', async () => {
  const t = tl.createTimeline({ title: 'x' });
  const c = tl.addClip(t.id, { source: 'job', spec: { capability: 't2v', prompt: 'p', seconds: 2 } });
  failNext = true;
  const { jobId } = await tl.generateClip(c.id);
  await until(() => getJob(jobId).status === 'failed');
  const s = tl.clipStatus(tl.getClip(c.id));
  assert.equal(s.state, 'failed');
  assert.match(s.error, /fell over/);
});

test('a job closed by a restart shows the clip as failed, not stuck', () => {
  const t = tl.createTimeline({ title: 'x' });
  const c = tl.addClip(t.id, { source: 'job', spec: { capability: 't2v', prompt: 'p', seconds: 2 } });
  const now = Date.now();
  db.prepare(`INSERT INTO media_jobs (id, capability, provider_id, status, progress, input_json, timeline_clip_id, owner, created_at, updated_at)
              VALUES ('mj_restart00001', 't2v', 'x', 'running', 0.2, '{}', ?, '999999999', ?, ?)`).run(c.id, now, now);
  db.prepare('UPDATE timeline_clips SET job_id = ? WHERE id = ?').run('mj_restart00001', c.id);
  return import('../server/media/providers/jobs.js').then(j => {
    j.closeStaleJobs();
    const s = tl.clipStatus(tl.getClip(c.id));
    assert.equal(s.state, 'failed');
    assert.match(s.error, /restarted/);
  });
});

test('render refuses while a clip has no file, naming it', async () => {
  const t = tl.createTimeline({ title: 'x' });
  tl.addClip(t.id, { source: 'file', file: 'a.mp4' });
  const c = tl.addClip(t.id, { source: 'job', spec: { capability: 't2v', prompt: 'p', seconds: 2 } });
  await assert.rejects(renderTimeline(t.id), e => e.code === 'clips_missing' && e.clips.includes(c.id));
});

test('routes round-trip a timeline', async () => {
  const app = express(); app.use(express.json());
  installTimelineRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const j = (p, m = 'GET', b) => fetch(url + p, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  try {
    const t = await (await j('/api/timelines', 'POST', { title: 'Show', fps: 30 })).json();
    assert.equal(t.timeline.fps, 30);
    const c1 = (await (await j(`/api/timelines/${t.timeline.id}/clips`, 'POST', { source: 'file', file: 'a.mp4' })).json()).clip;
    const c2 = (await (await j(`/api/timelines/${t.timeline.id}/clips`, 'POST', { source: 'file', file: 'b.mp4', trimIn: 0.5 })).json()).clip;
    assert.equal((await j(`/api/timelines/${t.timeline.id}/clips/reorder`, 'POST', { order: [c2.id, c1.id] })).status, 200);
    assert.equal((await j(`/api/timeline-clips/${c1.id}`, 'PATCH', { duration: 2.5, fit: 'pad' })).status, 200);
    const got = (await (await j(`/api/timelines/${t.timeline.id}`)).json()).timeline;
    assert.deepEqual(got.clips.map(c => c.id), [c2.id, c1.id]);
    assert.equal(got.clips[1].duration, 2.5);
    assert.equal(got.clips[1].status.state, 'ready');
    assert.equal((await j(`/api/timelines/${t.timeline.id}/clips`, 'POST', { source: 'file', file: '../x' })).status, 400);
    assert.ok((await (await j('/api/timelines')).json()).timelines.some(x => x.id === t.timeline.id));
    assert.equal((await j(`/api/timelines/${t.timeline.id}`, 'DELETE')).status, 200);
    assert.equal((await j(`/api/timelines/${t.timeline.id}`)).status, 404);
  } finally { server.close(); }
});
