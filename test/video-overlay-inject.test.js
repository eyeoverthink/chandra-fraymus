// Red-team round 4 (2026-12-07), V-2, from poc-overlay-inject.mjs: /api/video/overlay-text spliced x, y and color raw
// into the ffmpeg -vf graph (',drawtext=textfile=<file>' burned any file into the video) and format raw into the output
// name ('mp4/../../x.mp4' wrote outside data/video); body.path was joined into data/video unchecked.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import os from 'node:os';

const DATA = mkdtempSync(join(os.tmpdir(), 'chandra-r4-video-'));
process.env.CHANDRA_DATA_DIR = DATA;
const ve = await import('../server/media/video-engine.js');
const { apiScopeFor } = await import('../server/mcp/auth.js');
const { db } = await import('../server/db.js');
after(() => { try { db.close(); } catch { /* not opened */ } rmSync(DATA, { recursive: true, force: true, maxRetries: 3 }); });

let ffmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { ffmpeg = false; }
const clip = join(DATA, 'clip.mp4');
if (ffmpeg) execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1', '-pix_fmt', 'yuv420p', clip]);
const secret = join(DATA, 'dummy-secret.txt'); writeFileSync(secret, 'DUMMY_SECRET_VALUE_42');

test('the overlay route needs admin scope', () => {
  assert.equal(apiScopeFor('POST', '/api/video/overlay-text'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/video/trim'), 'run');
});

test('x, y, color and format are allow-listed', () => {
  for (const x of ['10,drawtext=textfile=dummy-secret.txt', '10:fontfile=x', "w'", '(w-text_w)/2+1', '1e5', 'NaN']) assert.throws(() => ve.pickPosition(x, 'x'), { status: 400 }, x);
  assert.equal(ve.pickPosition('center', 'x'), '(w-text_w)/2');
  assert.equal(ve.pickPosition(12, 'y'), '12');
  assert.equal(ve.pickPosition('-4.5', 'y'), '-4.5');
  assert.equal(ve.pickPosition(undefined, 'y'), 'h-th-40');
  for (const c of ['white:x=1', 'red,drawtext=x', '#fff', '0xffffff@0.5', 'blue;']) assert.throws(() => ve.pickColor(c), { status: 400 }, c);
  assert.equal(ve.pickColor('#AABBCC'), '0xaabbcc');
  assert.equal(ve.pickColor('Yellow'), 'yellow');
  for (const f of ['mp4/../../x.mp4', 'mkv', 'exe', 'mp4 ', '../mp4']) assert.throws(() => ve.pickFormat(f, ve.VIDEO_FORMATS, 'mp4'), { status: 400 }, f);
  assert.equal(ve.pickFormat('GIF', ve.VIDEO_FORMATS, 'mp4'), 'gif');
});

test('input paths are one file name inside data/video', async () => {
  writeFileSync(join(ve.VIDEO_DIR, 'ok.mp4'), 'x');
  assert.equal(ve.videoInputPath('/video/ok.mp4'), join(ve.VIDEO_DIR, 'ok.mp4'));
  for (const p of ['../dummy-secret.txt', '/video/../dummy-secret.txt', secret, 'sub/ok.mp4', '..\\dummy-secret.txt', '.hidden']) assert.throws(() => ve.videoInputPath(p), { status: 400 }, p);
  assert.throws(() => ve.videoInputPath('missing.mp4'), { status: 404 });
  // a junction inside data/video that points out of it is refused by its real path
  const out = join(DATA, 'outside'); mkdirSync(out); writeFileSync(join(out, 'leak.mp4'), 'x');
  const { symlinkSync } = await import('node:fs');
  symlinkSync(out, join(ve.VIDEO_DIR, 'jdir'), 'junction');
  assert.throws(() => ve.videoInputPath('jdir'), { status: 400 });
});

test('injected filter options are refused before ffmpeg runs; nothing is written outside data/video', { skip: !ffmpeg && 'ffmpeg not installed' }, async () => {
  const before = readdirSync(ve.VIDEO_DIR).length;
  await assert.rejects(ve.videoOverlayText(clip, 'hi', { x: '10,drawtext=textfile=dummy-secret.txt:fontsize=10' }), { status: 400 });
  await assert.rejects(ve.videoOverlayText(clip, 'hi', { color: 'white:x=2,drawtext=textfile=dummy-secret.txt' }), { status: 400 });
  const esc = join(DATA, 'escaped'); mkdirSync(esc);
  await assert.rejects(ve.videoOverlayText(clip, 'hi', { format: 'mp4/../../escaped/written-outside.mp4' }), { status: 400 });
  assert.deepEqual(readdirSync(esc), []);
  assert.equal(readdirSync(ve.VIDEO_DIR).length, before);
});

test('hostile text is drawn literally, not parsed as filter syntax', { skip: !ffmpeg && 'ffmpeg not installed' }, async () => {
  const { readFileSync } = await import('node:fs');
  const text = "it's 5:00, [x];drawtext=textfile=dummy-secret.txt %{eif:1:d} \\ end";
  const r = await ve.videoOverlayText(readFileSync(clip), text, { x: 'left', y: 'top', color: '#ff0000', fontSize: 12 });
  assert.ok(existsSync(r.path) && r.size > 0);
  assert.ok(r.path.startsWith(ve.VIDEO_DIR));
  assert.equal(readdirSync(os.tmpdir()).filter(f => f.startsWith('chandra-text-')).length, 0, 'text file cleaned up');
});
