// Cartoon show jobs with stand-in machines: style refs → series, sheets, scenes, episodes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const dir = mkdtempSync(join(tmpdir(), 'cartoon-jobs-'));
mkdirSync(join(dir, 'media'), { recursive: true });
process.env.CHANDRA_DATA_DIR = dir;
test.after(async () => { try { (await import('../server/db.js')).db.close(); } catch (_) { /* closed */ } rmSync(dir, { recursive: true, force: true }); });
const sharp = createRequire(import.meta.url)('sharp');
const C = await import('../server/media/cartoon/index.js');
const { SITCOM_2D } = await import('../server/media/cartoon/plan.js');
const { getSeries } = await import('../server/media/series.js');
const { lookJob } = await import('../server/media/looks/index.js');

export async function waitJob(job, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const j = lookJob(job.id); if (j.status === 'done' || j.status === 'error') return j; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('job did not finish');
}
let n = 0;
/** A stand-in painter: one flat picture per item, saved on the shelf like paintStills does. */
export const flatPainter = (colour = { r: 230, g: 170, b: 60 }) => async items => Promise.all(items.map(async it => {
  const path = join(dir, 'media', `${Date.now()}-${n++}.png`);
  await sharp({ create: { width: it.width || 640, height: it.height || 360, channels: 3, background: colour } })
    .composite([{ input: { create: { width: 120, height: 200, channels: 3, background: { r: 40, g: 120, b: 120 } } }, left: 100, top: 80 }]).png().toFile(path);
  return { ok: true, path, paintedOn: 'stand-in', prompt: it.prompt };
}));

test('style job paints original refs and makes a series from them with the written style', async () => {
  const seen = [];
  const job = C.startCartoonStyle({ name: 'Cold Storage Test', count: 5, deps: { paint: async (items, ...r) => { seen.push(...items); return flatPainter()(items, ...r); } } });
  const done = await waitJob(job);
  assert.equal(done.status, 'done', done.error);
  const s = getSeries(done.result.series);
  assert.ok(s, 'series stored');
  assert.equal(done.result.refs.length, 5);
  assert.equal(seen.length, 5);
  assert.ok(s.style.includes(SITCOM_2D.style), 'the written style is the series style');
  assert.ok(s.measured?.palette?.length > 0, 'palette measured from the refs');
  assert.equal(s.described, null, 'no vision description');
});

test('style job refuses when the painter fails every picture', async () => {
  const job = C.startCartoonStyle({ name: 'Broken Test', count: 3, deps: { paint: async items => items.map(() => ({ ok: false, error: 'card busy' })) } });
  const done = await waitJob(job);
  assert.equal(done.status, 'error'); assert.match(done.error, /card busy/);
});
